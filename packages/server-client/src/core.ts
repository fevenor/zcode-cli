import { realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { discoverServer, canonicalWorkspaceIdentity, type DiscoveredServer } from './discovery.js';
import { connectChannelClient, type Connection } from './connection.js';
import { fetchServerInfo } from './server-info.js';
import { helloMessageSchema, commandAckSchema, parseCommandEnvelope, zcodeProtocolMcpServerSchema } from './protocol.mjs';
import { withTimeout, delay } from './async.js';
import { ClientSession } from './client-session.js';
import { CLIENT_VERSION } from './version.js';
import type { ModelOption, ModelSelection, ProtocolObject, SessionOptions, Mode } from './types.js';

export interface CoreOptions { dataDir?: string; mode?: Mode; model?: ModelSelection; rpcTimeoutMs?: number }
export interface Workspace { workspacePath: string; workspaceIdentity: string; projectId?: string }
const QUERIES = new Set([
  'listMcpServerStatuses', 'listSessionSubagents', 'conversationWorkflowRunsV4',
  'conversationWorkflowRunEventsV4', 'getSkillReferenceCatalog', 'getPluginReferenceCatalog',
  'listPlugins', 'listSavedWorkflows', 'getSavedWorkflow', 'readWorkspacePresentation',
  'conversationFileChangesV4', 'conversationFileRewindPreviewV4', 'conversationPlansV4',
  'conversationWorkflowRunArtifactsV4', 'conversationWorkflowRunWorkspaceV4',
  'conversationWorkflowRunNodeResultV4', 'backgroundBashOutputV4', 'readSessionDebug',
  'setPluginEnabled', 'describePlugin', 'validatePlugin', 'setWorkspaceMcpTrust',
]);

/** Owns a single authenticated connection and all per-workspace/session attachments. */
export class ClientCore {
  readonly clientId = randomUUID();
  readonly options: CoreOptions;
  server?: DiscoveredServer;
  hello?: ProtocolObject;
  serverInfo?: ProtocolObject;
  private connection?: Connection;
  private connecting?: Promise<void>;
  private recovering?: Promise<void>;
  private closed = false;
  private generation = 0;
  private workspaces = new Map<string, Workspace>();
  private listeners = new Map<string, { dispose(): void }>();
  private sessions = new Map<string, ClientSession>();
  private creations = new Map<string, Promise<Workspace>>();
  constructor(options: CoreOptions = {}) { this.options = options; }

  async connect(): Promise<void> {
    if (this.closed) throw new Error('Client is disposed');
    if (this.recovering) return this.recovering;
    if (this.connection) return;
    if (!this.connecting) this.connecting = this.establish().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }
  private async establish(): Promise<void> {
    const server = await discoverServer(this.options.dataDir ? { ...process.env, ZCODE_DATA_BASE_DIR: this.options.dataDir } : process.env);
    const info = await fetchServerInfo(server.host, server.port, server.ingressToken);
    if (info.protocolVersion !== 1) throw new Error(`Unsupported server remote protocol ${info.protocolVersion}`);
    if (this.server && this.server.installationId !== server.installationId) throw new Error('Server identity changed; reopen the client');
    const connection = await connectChannelClient(server);
    try {
      const channel = connection.client.getChannel('zcode-agent');
      const hello = helloMessageSchema.parse(await withTimeout(channel.call('helloConversationV4', [{}]), 15000, 'hello'));
      await withTimeout(channel.call('initializeConversationV4', [{ kind: 'clientHello', protocolVersion: 3,
        clientId: this.clientId, clientKind: 'web', appVersion: `z-cli ${CLIENT_VERSION}`, capabilities: { historyFirst: true,
          ...(hello.capabilities.workflowRunDeltas === true ? { workflowRunDeltas: true } : {}) } }]), 15000, 'initialize');
      this.server = server; this.serverInfo = info; this.hello = hello; this.connection = connection;
      const generation = ++this.generation;
      connection.onClose(() => {
        if (this.closed || this.connection !== connection) return;
        this.connection = undefined;
        for (const item of this.listeners.values()) item.dispose();
        this.listeners.clear();
        for (const session of this.sessions.values()) session.connectionLost();
        this.recovering = this.reconnect().finally(() => { this.recovering = undefined; });
        void this.recovering.catch(error => { for (const session of this.sessions.values()) session.fail(error); });
      });
      for (const workspace of this.workspaces.values()) this.listen(workspace, generation);
    } catch (error) { await connection.close(); throw error; }
  }
  private async reconnect(): Promise<void> {
    let last: unknown;
    for (const ms of [250, 1000, 2000, 4000, 8000]) {
      if (this.closed) return;
      await delay(ms);
      try {
        await this.establish();
        // raw calls below deliberately bypass connect(), which is waiting on this recovery.
        for (const session of this.sessions.values()) await session.attach(true);
        return;
      } catch (error) { last = error; const c = this.connection; this.connection = undefined; await c?.close(); }
    }
    throw new Error(`Server reconnection failed: ${last instanceof Error ? last.message : String(last)}`);
  }
  private listen(workspace: Workspace, generation = this.generation): void {
    if (this.listeners.has(workspace.workspacePath)) return;
    const listener = this.connection!.client.getChannel('zcode-agent').listen<ProtocolObject>('onDynamicConversationFrame', workspace)(wire => {
      if (generation !== this.generation || typeof wire.topic !== 'string') return;
      const id = wire.topic.startsWith('conversation/') ? wire.topic.slice(13) : '';
      const session = this.sessions.get(`${workspace.workspacePath}\0${id}`);
      session?.receive(wire);
    });
    this.listeners.set(workspace.workspacePath, listener);
  }
  /** Internal transport boundary. Frontends use session.query and workspaceQuery. */
  async rpc<T = any>(channel: string, method: string, params: unknown, direct = false): Promise<T> {
    if (!direct) await this.connect();
    if (!this.connection) throw new Error('Server connection unavailable');
    return withTimeout(this.connection.client.getChannel(channel).call<T>(method, [params]), this.options.rpcTimeoutMs ?? 45000, method);
  }
  private async path(cwd: string): Promise<string> {
    if (!isAbsolute(cwd)) throw new Error('cwd must be an absolute directory');
    const path = await realpath(cwd);
    if (!(await stat(path)).isDirectory()) throw new Error('cwd must be a directory');
    return path;
  }
  async workspace(cwd: string, create = false): Promise<Workspace> {
    await this.connect();
    const path = await this.path(cwd);
    let workspace = this.workspaces.get(path);
    if (!workspace) {
      workspace = { workspacePath: path, workspaceIdentity: canonicalWorkspaceIdentity(this.server!, path) };
      this.workspaces.set(path, workspace);
      this.listen(workspace);
    }
    if (!create || workspace.projectId) return workspace;
    let pending = this.creations.get(path);
    if (!pending) {
      pending = this.admit(workspace).finally(() => this.creations.delete(path));
      this.creations.set(path, pending);
    }
    return pending;
  }
  private async admit(workspace: Workspace): Promise<Workspace> {
    const projects = await this.rpc<ProtocolObject[]>('project', 'readProjects', {});
    const candidates = projects.filter(project => !project.deleted).flatMap(project => (project.roots ?? [project.primaryRoot]).filter(Boolean).map((item: any) => ({ project, root: typeof item === 'string' ? item : item.rootPath })))
      // Server 3.17.2 requires cwd to be an explicitly registered root, not a descendant.
      .filter(({ root }: { root: string }) => root === workspace.workspacePath)
      .sort((a: any, b: any) => b.root.length - a.root.length);
    const project = candidates[0]?.project ?? await this.rpc('project', 'saveProject', {
      name: basename(workspace.workspacePath), roots: [workspace.workspacePath], primaryRoot: workspace.workspacePath,
    });
    if (!project?.id) throw new Error('Server did not return a project identity');
    workspace.projectId = project.id;
    await this.rpc('source-server-workspace', 'resolveWorkspace', { workspacePath: workspace.workspacePath, legacyRouteHint: workspace.workspaceIdentity });
    await this.rpc('project', 'prepareSession', { projectId: project.id });
    await this.rpc('zcode-agent', 'initialize', workspace);
    return workspace;
  }
  async models(): Promise<{ models: ModelOption[]; preferredSelection?: ModelSelection; effectiveSelection?: ModelSelection; selectionIssue?: unknown }> {
    const view = await this.rpc('model-selection', 'getView', {});
    const models: ModelOption[] = (view.providers ?? []).flatMap((p: any) => (p.models ?? []).map((m: any) => ({
      ...m, providerId: p.providerId, providerName: p.providerName ?? p.name ?? p.providerId,
      modelId: m.modelId, name: m.name ?? m.displayName ?? m.modelId,
      reasoningLevels: (m.config?.optionSpecs?.reasoningLevel?.values ?? []).map((v: any) => typeof v === 'string' ? v : v.value ?? v.id).filter(Boolean),
    })));
    return { models, preferredSelection: view.preferredSelection, effectiveSelection: view.effectiveSelection, selectionIssue: view.selectionIssue };
  }
  async createSession(cwd: string, options: SessionOptions = {}): Promise<ClientSession> {
    const workspace = await this.workspace(cwd, true);
    const mcpServers = options.mcpServers?.map(server => zcodeProtocolMcpServerSchema.parse(server));
    const model = options.model ?? this.options.model ?? (await this.models()).effectiveSelection;
    const id = `sess_${randomUUID()}`;
    const ack = await this.sendCommand(workspace, null, 'createSession', {
      sessionId: id, workspaceId: workspace.workspaceIdentity, additionalDirectories: options.additionalDirectories ?? [],
      config: { mode: options.mode ?? this.options.mode ?? 'guarded', ...(model ? { modelSelection: model } : {}) },
      ...(mcpServers ? { mcpServers } : {}),
    }, { projectId: workspace.projectId });
    const sessionId = ack.result?.sessionId;
    if (!sessionId) throw new Error('createSession ACK has no session identity');
    const session = await this.open(workspace, sessionId, true);
    // createSession may accept while the server rejects an optional initial configuration.
    // Confirm the requested policy before any frontend can submit its first prompt.
    await session.setMode(options.mode ?? this.options.mode ?? 'guarded');
    if (model) await session.setModel(model);
    return session;
  }
  async loadSession(cwd: string, id: string, options: { mcpServers?: ProtocolObject[]; additionalDirectories?: string[] } = {}): Promise<ClientSession> {
    const workspace = await this.workspace(cwd, true);
    const existing = this.sessions.get(`${workspace.workspacePath}\0${id}`);
    if (options.mcpServers !== undefined || options.additionalDirectories !== undefined) {
      await this.rpc('zcode-agent', 'resumeSession', { ...workspace, sessionId: id,
        ...(options.mcpServers ? { mcpServers: options.mcpServers.map(server => zcodeProtocolMcpServerSchema.parse(server)) } : {}),
        ...(options.additionalDirectories ? { additionalDirectories: options.additionalDirectories } : {}),
      });
    }
    if (existing) return existing;
    return this.open(workspace, id, false);
  }
  private async open(workspace: Workspace, id: string, owned: boolean): Promise<ClientSession> {
    const key = `${workspace.workspacePath}\0${id}`;
    const current = this.sessions.get(key);
    if (current) { await current.ready(); return current; }
    const session = new ClientSession(this, workspace, id, owned);
    this.sessions.set(key, session);
    try { await session.attach(); return session; }
    catch (error) { this.sessions.delete(key); await session.detach().catch(() => {}); if (owned) await this.rpc('zcode-session', 'closeSession', { ...workspace, sessionId: id }).catch(() => {}); throw error; }
  }
  forget(session: ClientSession): void { this.sessions.delete(`${session.cwd}\0${session.id}`); }
  async listSessions(cwd?: string): Promise<ProtocolObject[]> {
    if (cwd) {
      const workspace = await this.workspace(cwd);
      const sessions = await this.rpc<ProtocolObject[]>('zcode-agent', 'listSessions', workspace);
      const result = new Map<string, ProtocolObject>(sessions.map(s => [s.sessionId, { ...s, cwd: s.workspace?.workspacePath ?? workspace.workspacePath }]));
      for (const session of this.sessions.values()) if (session.cwd === workspace.workspacePath && !result.has(session.id)) {
        result.set(session.id, { sessionId: session.id, cwd: session.cwd, title: session.snapshot.meta?.title ?? '',
          workspace: { workspacePath: session.cwd }, status: session.snapshot.control.phase });
      }
      return [...result.values()];
    }
    const projects = await this.rpc<ProtocolObject[]>('project', 'readProjects', {});
    const paths = [...new Set<string>(projects.filter(p => !p.deleted).flatMap(p => p.roots ?? [p.primaryRoot]).filter(Boolean).map((r: any) => typeof r === 'string' ? r : r.rootPath))];
    const result: ProtocolObject[] = [];
    for (const path of paths) result.push(...await this.listSessions(path));
    return [...new Map(result.map(s => [s.sessionId, s])).values()];
  }
  async workspaceQuery(cwd: string, method: string, params: ProtocolObject = {}): Promise<any> {
    const workspace = await this.workspace(cwd);
    return this.query(workspace, method, params);
  }
  async auth(method: string, args: unknown[] = []): Promise<any> {
    if (!['getProviders', 'getActiveProvider', 'startOAuthWithPolling', 'pollPendingOAuth', 'cancelPending', 'logout', 'logoutAll'].includes(method))
      throw new Error(`Unsupported authentication action: ${method}`);
    await this.connect();
    return withTimeout(this.connection!.client.getChannel('oauth').call(method, args), 45000, `oauth/${method}`);
  }
  async closeSession(cwd: string, id: string): Promise<void> {
    const workspace = await this.workspace(cwd);
    const attached = this.sessions.get(`${workspace.workspacePath}\0${id}`);
    if (attached) return attached.close();
    const state = await this.rpc('zcode-agent', 'getSessionLifecycle', { ...workspace, sessionId: id });
    if (state?.state === 'unloaded') return;
    // Stop is a session lifecycle operation; it does not activate a cold conversation.
    await this.rpc('zcode-agent', 'stopSessionRuntime', { ...workspace, sessionId: id });
  }
  async query(workspace: Workspace, method: string, params: ProtocolObject = {}): Promise<any> {
    if (!QUERIES.has(method)) throw new Error(`Unsupported server query: ${method}`);
    return this.rpc('zcode-agent', method, { ...params, ...workspace });
  }
  async sendCommand(workspace: Workspace, sessionId: string | null, type: string, payload: unknown,
    options: { commandId?: string; baseRevision?: number; baseLogEpoch?: string; projectId?: string } = {}): Promise<ProtocolObject> {
    const parsed = parseCommandEnvelope({ commandId: options.commandId ?? randomUUID(), clientId: this.clientId,
      sessionId, type, payload, issuedAt: Date.now(),
      ...(options.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
      ...(options.baseLogEpoch ? { baseLogEpoch: options.baseLogEpoch } : {}),
    });
    if (!parsed.ok) throw new Error(`Invalid ${type}: ${parsed.error.message}`);
    let ack: ProtocolObject;
    try {
      ack = commandAckSchema.parse(await this.rpc('zcode-agent', 'sendConversationCommandV4', { ...workspace,
        ...(options.projectId ? { projectId: options.projectId } : {}), envelope: parsed.envelope }));
    } catch (error) {
      // Never blindly replay a side effect after a transport failure. Query its stable ID.
      try {
        const query = await this.rpc('zcode-agent', 'queryConversationCommandsV4', { ...workspace,
          commands: [{ sessionId, commandId: parsed.envelope.commandId }] });
        const found = query.results?.[0]?.result;
        if (!found || found === 'unknown') throw error;
        ack = commandAckSchema.parse(found);
      } catch { throw new Error(`${type} outcome is unknown; command ${parsed.envelope.commandId}. ${error instanceof Error ? error.message : error}`); }
    }
    if (!['accepted', 'duplicate', 'noop', 'stale'].includes(ack.status)) throw new Error(`${type}: ${ack.reasonCode ?? ack.status}${ack.message ? ` — ${ack.message}` : ''}`);
    return ack;
  }
  async dispose(): Promise<void> {
    if (this.closed) return;
    // Idle sessions created by this client may release their runtime. Shared/running sessions only detach.
    for (const session of [...this.sessions.values()]) {
      if (session.owned && !session.hasPendingOperation && session.snapshot && !session.snapshot.control.canStop && !session.snapshot.backgroundWorks.some(w => ['running', 'pending'].includes(w.status)))
        await session.close().catch(() => {});
      else await session.detach().catch(() => {});
    }
    this.closed = true;
    for (const listener of this.listeners.values()) listener.dispose();
    this.listeners.clear();
    const connection = this.connection; this.connection = undefined;
    await connection?.close();
  }
}
