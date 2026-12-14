import { RequestError, type ClientCapabilities, type InitializeRequest, type InitializeResponse, type NewSessionRequest, type LoadSessionRequest, type ResumeSessionRequest, type PromptRequest, type PromptResponse, type SessionConfigOption, type SessionUpdate, type ListSessionsRequest, type ListSessionsResponse } from "@agentclientprotocol/sdk";
import { ClientCore, CLIENT_VERSION, effectiveMode, type ClientSession, type ConversationRow, type Mode, type ModelSelection, type ModelOption, type ProtocolObject, type SessionOptions, type Snapshot } from "@zcode-cli/server-client";
import { absolutePath, mcpServers, promptInput, type ClientRequests } from "./content.js";
import { SessionProjector } from "./projection.js";
import { requestInteraction } from "./interactions.js";

export interface AcpOptions { dataDir?: string; mode?: Mode; model?: ModelSelection }
export type AcpCore = Pick<ClientCore, "clientId" | "connect" | "models" | "createSession" | "loadSession" | "listSessions" | "dispose">;
export type AcpSession = Pick<ClientSession, "id" | "cwd" | "snapshot" | "rows" | "onChange" | "submit" | "cancel" | "compact" | "command" | "setMode" | "setModel" | "resolveInteraction" | "historyPages" | "close" | "detach" | "delete" | "fork" | "upload">;
interface AttachedSession {
  session: AcpSession;
  projector: SessionProjector;
  unsubscribe: () => void;
  stream: boolean;
  config: string;
  mode: string;
  active?: AbortController;
  closing?: boolean;
  interactions: Map<string, AbortController>;
  turn?: Promise<PromptResponse>;
}

export const MODES = [
  { id: "guarded", name: "Guarded", description: "Ask for approval when required by server policy." },
  { id: "plan", name: "Plan", description: "Plan the work before making changes." },
  { id: "build", name: "Build", description: "Implement work using the server's build mode." },
  { id: "edit", name: "Edit", description: "Edit files using the server's edit mode." },
  { id: "yolo", name: "Full access", description: "Allow actions without interactive permission checks where server policy permits." },
];
export const modelId = (model: { providerId: string; modelId: string }): string => `${encodeURIComponent(model.providerId)}/${encodeURIComponent(model.modelId)}`;

const MAX_PENDING_ACP_UPDATES = 4096;
const MAX_PENDING_ACP_BYTES = 16 * 1024 * 1024;
interface QueuedUpdate { sessionId: string; update: SessionUpdate; bytes: number }

/** ACP is a view of ClientCore. It never connects to a model or executes tools itself. */
export class ZCodeAcpAgent {
  readonly core: AcpCore;
  private initialized = false;
  private initializing = false;
  private disposed = false;
  private disposal?: Promise<void>;
  private capabilities: ClientCapabilities = {};
  private sessions = new Map<string, AttachedSession>();
  private locations = new Map<string, string>();
  private mutations = new Map<string, Promise<unknown>>();
  private catalog: ModelOption[] = [];
  private connectionSignal?: AbortSignal;
  private outgoingQueue: Array<QueuedUpdate | undefined> = [];
  private outgoingHead = 0;
  private outgoingCount = 0;
  private outgoingBytes = 0;
  private outgoingDrain?: Promise<void>;
  private finishDrain?: () => void;
  private transportError?: unknown;
  notify: (method: string, params: unknown) => Promise<void> = async () => undefined;
  clientRpc: ClientRequests = { request: async method => { throw RequestError.methodNotFound(method); } };

  constructor(options: AcpOptions = {}, core?: AcpCore) {
    this.core = core ?? new ClientCore(options);
  }

  bindConnectionSignal(signal: AbortSignal): void { this.connectionSignal = signal; }

  async initialize(params: InitializeRequest): Promise<InitializeResponse> {
    if (this.initialized || this.initializing) throw RequestError.invalidRequest(undefined, "Already initialized");
    if (params.protocolVersion < 1) throw RequestError.unsupportedProtocolVersion(params.protocolVersion, [1]);
    this.initializing = true;
    try { await this.core.connect(); await this.refreshModels(); }
    finally { this.initializing = false; }
    this.capabilities = params.clientCapabilities ?? {};
    this.initialized = true;
    return {
      protocolVersion: 1, agentInfo: { name: "zcode-cli", title: "ZCode CLI", version: CLIENT_VERSION }, authMethods: [],
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, embeddedContext: true, audio: false },
        mcpCapabilities: { http: true, sse: true },
        sessionCapabilities: { list: {}, resume: {}, close: {}, delete: {}, additionalDirectories: {} },
        _meta: { zcode: { requestInput: true, forkSession: true, modelSelection: true } },
      },
      _meta: { zcode: { extensions: ["_zcode/list_models", "_zcode/fork_session", "_zcode/request_input"], execution: "server" } },
    };
  }

  private ready(closing = false): void {
    if (!this.initialized) throw RequestError.invalidRequest(undefined, "initialize must complete first");
    if (this.disposed) throw RequestError.invalidRequest(undefined, "Connection is closing");
    if (this.transportError && !closing) throw this.transportError;
  }
  private get(id: string): AttachedSession {
    this.ready();
    const attached = this.sessions.get(id);
    if (!attached) throw RequestError.sessionNotFound(id);
    return attached;
  }
  private async refreshModels(): Promise<void> { this.catalog = (await this.core.models()).models; }
  private failOutput(error: unknown): void {
    if (this.transportError) return;
    this.transportError = error || new Error("ACP output failed");
    this.outgoingQueue = []; this.outgoingHead = 0; this.outgoingCount = 0; this.outgoingBytes = 0;
    this.finishDrain?.();
  }
  private emit(id: string, update: SessionUpdate): void {
    if (this.transportError) return;
    let bytes: number;
    try { bytes = Buffer.byteLength(JSON.stringify({ sessionId: id, update })); }
    catch (error) { this.failOutput(error); return; }
    if (this.outgoingCount >= MAX_PENDING_ACP_UPDATES || this.outgoingBytes + bytes > MAX_PENDING_ACP_BYTES) {
      this.failOutput(new Error("ACP output backlog exceeded its safety limit"));
      return;
    }
    this.outgoingQueue.push({ sessionId: id, update, bytes });
    this.outgoingCount++;
    this.outgoingBytes += bytes;
    if (!this.outgoingDrain) {
      this.outgoingDrain = new Promise(resolve => { this.finishDrain = resolve; });
      void this.drainOutgoing();
    }
  }
  async flush(): Promise<void> {
    while (this.outgoingDrain && !this.transportError) await this.outgoingDrain;
    if (this.transportError) throw this.transportError;
  }
  private async drainOutgoing(): Promise<void> {
    try {
      while (this.outgoingHead < this.outgoingQueue.length) {
        // 正在发送的消息计入上限，发送完成后立即释放引用。
        const item = this.outgoingQueue[this.outgoingHead]!;
        await this.notify("session/update", { sessionId: item.sessionId, update: item.update });
        if (this.transportError) return;
        this.outgoingQueue[this.outgoingHead++] = undefined;
        this.outgoingCount--;
        this.outgoingBytes -= item.bytes;
        if (this.outgoingHead >= 1024 && this.outgoingHead * 2 >= this.outgoingQueue.length) {
          this.outgoingQueue = this.outgoingQueue.slice(this.outgoingHead);
          this.outgoingHead = 0;
        }
      }
      this.outgoingQueue = [];
      this.outgoingHead = 0;
    } catch (error) {
      this.failOutput(error);
    } finally {
      this.finishDrain?.();
      this.finishDrain = undefined;
      this.outgoingDrain = undefined;
    }
  }
  private async notice(id: string, text: string): Promise<void> {
    this.emit(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    await this.flush();
  }

  private selection(snapshot: Snapshot): ModelSelection | undefined {
    if (snapshot.config.modelSelection?.providerId && snapshot.config.modelSelection.modelId) return snapshot.config.modelSelection;
    const model = this.catalog.find(m => m.modelId === snapshot.config.model && (m.providerId === snapshot.config.provider || m.providerName === snapshot.config.provider));
    return model ? { providerId: model.providerId, modelId: model.modelId, ...(snapshot.config.thought ? { options: { reasoningLevel: snapshot.config.thought } } : {}) } : undefined;
  }
  private configOptions(session: AcpSession): SessionConfigOption[] {
    const snapshot = session.snapshot;
    const options: SessionConfigOption[] = [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: effectiveMode(snapshot), options: MODES.map(m => ({ value: m.id, name: m.name, description: m.description })) }];
    const selected = this.selection(snapshot);
    if (!selected) return options;
    const catalog = [...this.catalog];
    let current = catalog.find(m => modelId(m) === modelId(selected));
    if (!current) {
      current = { ...selected, providerName: selected.providerId, name: selected.modelId, reasoningLevels: snapshot.config.thoughtLevels ?? [] };
      catalog.push(current);
    }
    options.push({ id: "model", name: "Model", category: "model", type: "select", currentValue: modelId(selected), options: catalog.map(m => ({ value: modelId(m), name: `${m.providerName}: ${m.name || m.modelId}` })) });
    const effort = selected.options?.reasoningLevel ?? snapshot.config.thought;
    const levels = current.reasoningLevels ?? [];
    if (levels.length && typeof effort === "string" && levels.includes(effort)) options.push({ id: "reasoning_effort", name: "Reasoning effort", category: "thought_level", type: "select", currentValue: effort, options: levels.map(value => ({ value, name: value })) });
    return options;
  }
  private sessionState(session: AcpSession) {
    return { modes: { currentModeId: effectiveMode(session.snapshot), availableModes: MODES }, configOptions: this.configOptions(session), _meta: { zcode: { permissionMode: session.snapshot.config.mode, planEnabled: session.snapshot.config.planEnabled === true } } };
  }
  private attach(session: AcpSession, stream: boolean): AttachedSession {
    const old = this.sessions.get(session.id);
    if (old?.active) throw new RequestError(-32003, "Session has an active prompt");
    old?.unsubscribe();
    for (const controller of old?.interactions.values() ?? []) controller.abort();
    const attached: AttachedSession = { session, stream, projector: new SessionProjector(), config: JSON.stringify(this.configOptions(session)), mode: effectiveMode(session.snapshot), interactions: new Map(), unsubscribe: () => undefined };
    this.sessions.set(session.id, attached);
    this.locations.set(session.id, session.cwd);
    attached.unsubscribe = session.onChange(change => {
      if (change.type === "error") {
        if (!change.detached) void this.notice(session.id, `Server connection error: ${change.error.message}`).catch(() => undefined);
      } else if (change.type === "snapshot" && attached.stream) {
        attached.projector.removeRows(change.removedRowIds ?? []);
        this.project(attached, change.snapshot, change.previous, change.changedRows, change.rowAppends);
      }
    }, false);
    return attached;
  }
  private project(attached: AttachedSession, snapshot: Snapshot, previous?: Snapshot, changedRows?: readonly ConversationRow[],
    appends?: readonly { rowId: number; path: string; append: string }[]): void {
    const { session, projector } = attached;
    if (!attached.active) this.observeInteractions(attached, snapshot);
    const rows = changedRows ?? (previous === snapshot ? [] : snapshot.rows.window);
    for (const update of projector.project(rows, false, this.core.clientId, appends)) this.emit(session.id, update);
    for (const update of projector.state(snapshot)) this.emit(session.id, update);
    if (previous?.config === snapshot.config) return;
    const config = this.configOptions(session);
    const encoded = JSON.stringify(config);
    if (attached.config !== encoded) {
      attached.config = encoded;
      this.emit(session.id, { sessionUpdate: "config_option_update", configOptions: config });
    }
    if (attached.mode !== effectiveMode(snapshot)) {
      attached.mode = effectiveMode(snapshot);
      this.emit(session.id, { sessionUpdate: "current_mode_update", currentModeId: effectiveMode(snapshot) });
    }
  }
  private observeInteractions(attached: AttachedSession, snapshot: Snapshot): void {
    for (const [id, controller] of attached.interactions) {
      if (!snapshot.pendingInteractions.some(item => item.interactionId === id)) { controller.abort(); attached.interactions.delete(id); }
    }
    for (const interaction of snapshot.pendingInteractions) {
      if (attached.interactions.has(interaction.interactionId)) continue;
      const controller = new AbortController();
      attached.interactions.set(interaction.interactionId, controller);
      void (async () => {
        try {
          const answer = await requestInteraction(attached.session.id, interaction, this.capabilities, this.clientRpc, async update => { this.emit(attached.session.id, update); await this.flush(); }, controller.signal);
          if (!controller.signal.aborted) await attached.session.resolveInteraction(interaction.interactionId, answer);
        } catch (error) {
          if (controller.signal.aborted) return;
          await this.notice(attached.session.id, `Interactive input failed: ${error instanceof Error ? error.message : String(error)}`);
          await attached.session.cancel();
        }
      })().catch(() => undefined);
    }
  }
  private lifecycleOptions(params: { cwd: string; mcpServers?: NewSessionRequest["mcpServers"]; additionalDirectories?: string[]; [key: string]: unknown }): SessionOptions {
    absolutePath(params.cwd);
    if (params.systemPrompt != null) throw RequestError.invalidParams(undefined, "Client system prompts are not supported by the server adapter");
    if (params.additionalDirectories !== undefined && !Array.isArray(params.additionalDirectories)) throw RequestError.invalidParams(undefined, "additionalDirectories must be an array");
    return {
      ...(params.mcpServers !== undefined ? { mcpServers: mcpServers(params.mcpServers, params.cwd) } : {}),
      ...(params.additionalDirectories !== undefined ? { additionalDirectories: params.additionalDirectories.map(path => absolutePath(path, "additionalDirectories")) } : {}),
    };
  }
  private commands(id: string): void {
    this.emit(id, { sessionUpdate: "available_commands_update", availableCommands: [
      { name: "compact", description: "Compact this session's context." },
      { name: "status", description: "Show the current session mode and model." },
    ] });
  }
  async sessionNew(params: NewSessionRequest) {
    this.ready();
    const options = this.lifecycleOptions(params);
    const session = await this.core.createSession(params.cwd, { ...options, mcpServers: options.mcpServers ?? [] });
    const attached = this.attach(session, true);
    attached.projector.seed(session.rows);
    this.commands(session.id);
    await this.flush();
    return { sessionId: session.id, ...this.sessionState(session) };
  }
  async sessionLoad(params: LoadSessionRequest) { return this.load(params, true); }
  async sessionResume(params: ResumeSessionRequest) { return this.load(params, false); }
  private async load(params: LoadSessionRequest | ResumeSessionRequest, replay: boolean) {
    this.ready();
    return this.mutate(params.sessionId, async () => {
      if (this.sessions.get(params.sessionId)?.active) throw new RequestError(-32003, "Session has an active prompt");
      const session = await this.core.loadSession(params.cwd, params.sessionId, this.lifecycleOptions(params));
      const attached = this.attach(session, false);
      try {
        if (replay) {
          const replayProjector = new SessionProjector();
          let previousRowId = -Infinity;
          for await (const page of session.historyPages()) {
            if (page.some((row, index) => index > 0 && row.rowId <= page[index - 1]!.rowId) || (page[0] && page[0].rowId <= previousRowId)) {
              throw new Error("History pages are not in ascending row order");
            }
            for (const row of page) {
              previousRowId = row.rowId;
              for (const update of replayProjector.project([row], true)) this.emit(session.id, update);
            }
            await this.flush();
            replayProjector.retainRows(new Set(session.rows.map(row => row.rowId)));
          }
          attached.projector = replayProjector;
          attached.stream = true;
          this.project(attached, session.snapshot, undefined, session.rows);
        } else attached.projector.seed(session.rows);
        if (!replay) {
          attached.stream = true;
          this.project(attached, session.snapshot, session.snapshot);
        }
        this.commands(session.id);
        await this.flush();
        return this.sessionState(session);
      } catch (error) {
        attached.unsubscribe();
        this.sessions.delete(session.id);
        await session.detach();
        throw error;
      }
    });
  }
  async sessionList(params: ListSessionsRequest = {}): Promise<ListSessionsResponse> {
    this.ready();
    if (params.cursor) throw RequestError.invalidParams(undefined, "Unknown session list cursor");
    const rows = await this.core.listSessions(params.cwd ? absolutePath(params.cwd) : undefined);
    const sessions = rows.map(row => {
      const id = String(row.sessionId ?? row.id ?? "");
      const cwd = row.cwd ?? row.workspace?.workspacePath ?? row.workspacePath ?? params.cwd;
      if (!id || typeof cwd !== "string") throw new Error("Server returned a session without an ID or workspace");
      this.locations.set(id, cwd);
      const at = row.updatedAt ?? row.createdAt;
      const date = at === undefined ? undefined : new Date(at);
      return { sessionId: id, cwd, ...(typeof row.title === "string" ? { title: row.title } : {}), ...(date && Number.isFinite(date.getTime()) ? { updatedAt: date.toISOString() } : {}), ...(Array.isArray(row.additionalDirectories) ? { additionalDirectories: row.additionalDirectories } : {}) };
    });
    return { sessions };
  }
  private mutate<T>(id: string, op: () => Promise<T>): Promise<T> {
    const result = (this.mutations.get(id) ?? Promise.resolve()).catch(() => undefined).then(op);
    this.mutations.set(id, result);
    void result.finally(() => { if (this.mutations.get(id) === result) this.mutations.delete(id); }).catch(() => undefined);
    return result;
  }
  async sessionSetConfigOption(params: { sessionId: string; configId: string; value: string | boolean }) {
    this.ready();
    return this.mutate(params.sessionId, async () => {
      const attached = this.get(params.sessionId);
      if (typeof params.value !== "string") throw RequestError.invalidParams(undefined, "This configuration option expects a string");
      await this.refreshModels();
      const { session } = attached;
      if (params.configId === "mode") {
        if (!MODES.some(mode => mode.id === params.value)) throw RequestError.invalidParams(undefined, "Unknown mode");
        await session.setMode(params.value as Mode);
      } else if (params.configId === "model") {
        const model = this.catalog.find(model => modelId(model) === params.value);
        if (!model) throw RequestError.invalidParams(undefined, "Unknown model");
        const previous = this.selection(session.snapshot)?.options?.reasoningLevel ?? session.snapshot.config.thought;
        // Do not carry an incompatible effort across models; the server chooses its default.
        await session.setModel({ providerId: model.providerId, modelId: model.modelId, ...(model.reasoningLevels.includes(previous) ? { options: { reasoningLevel: previous } } : {}) });
      } else if (params.configId === "reasoning_effort") {
        const selected = this.selection(session.snapshot);
        const model = selected && this.catalog.find(model => modelId(model) === modelId(selected));
        if (!selected || !model?.reasoningLevels.includes(params.value)) throw RequestError.invalidParams(undefined, "Unsupported reasoning effort for the current model");
        await session.setModel({ ...selected, options: { reasoningLevel: params.value } });
      } else throw RequestError.invalidParams(undefined, "Unknown configuration option");
      this.project(attached, session.snapshot);
      await this.flush();
      return { configOptions: this.configOptions(session) };
    });
  }
  async sessionSetMode(params: { sessionId: string; modeId: string }) {
    await this.sessionSetConfigOption({ sessionId: params.sessionId, configId: "mode", value: params.modeId });
    return {};
  }
  async sessionPrompt(params: PromptRequest, requestSignal?: AbortSignal): Promise<PromptResponse> {
    const attached = this.get(params.sessionId);
    if (!attached.stream || attached.closing) throw new RequestError(-32003, "Session is loading or closing");
    if (attached.active) throw new RequestError(-32003, "A prompt is already active in this session");
    if (attached.session.snapshot.control.canStop) throw new RequestError(-32003, "Session already has a running turn");
    const controller = new AbortController();
    attached.active = controller;
    // ACP 请求取消信号也会在连接断开时触发。会话取消由 session/cancel 处理，断连只分离本地视图。
    const operation = this.prompt(attached, params, controller.signal, requestSignal);
    attached.turn = operation;
    try { return await operation; }
    finally { if (attached.active === controller) { attached.active = undefined; attached.turn = undefined; } }
  }
  private async prompt(attached: AttachedSession, params: PromptRequest, signal: AbortSignal, requestSignal?: AbortSignal): Promise<PromptResponse> {
    const { session } = attached;
    try {
      // ACP 请求信号只约束提交前的输入读取与上传。提交给服务端后，断开编辑器
      // 应分离视图并让远端任务继续，由 session/cancel 单独负责显式取消。
      const inputSignal = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
      const input = await promptInput(params.prompt, session, this.capabilities, this.clientRpc, inputSignal);
      inputSignal.throwIfAborted();
      this.ready();
      const command = input.attachments?.length ? undefined : input.text.trim();
      if (command === "/compact") {
        await session.compact(signal);
        await this.notice(session.id, "Context compaction completed.");
        return { stopReason: "end_turn" };
      }
      if (command === "/status") {
        await this.notice(session.id, JSON.stringify(this.sessionState(session), null, 2));
        return { stopReason: "end_turn" };
      }
      const result = await session.submit(input, {
        signal,
        interactionSignal: this.connectionSignal,
        onInteraction: (interaction, interactionSignal) => requestInteraction(session.id, interaction, this.capabilities, this.clientRpc, async update => { this.emit(session.id, update); await this.flush(); }, interactionSignal),
      });
      this.project(attached, result.snapshot);
      await this.flush();
      return { stopReason: result.status === "cancelled" ? "cancelled" : "end_turn" };
    } catch (error) {
      if ((signal.aborted || requestSignal?.aborted) && (error instanceof Error && error.name === "AbortError" || attached.closing)) { await this.flush(); return { stopReason: "cancelled" }; }
      throw error;
    }
  }
  async sessionCancel(params: { sessionId: string }): Promise<void> {
    const attached = this.sessions.get(params.sessionId);
    if (!attached) return;
    if (attached.active) attached.active.abort(new DOMException("Prompt cancelled by client", "AbortError"));
    else if (attached.session.snapshot.control.canStop) {
      for (const controller of attached.interactions.values()) controller.abort();
      await this.stopAndWait(attached);
    }
  }
  private async stopAndWait(attached: AttachedSession): Promise<void> {
    await attached.session.cancel();
    if (!attached.session.snapshot.control.canStop) return;
    await new Promise<void>((resolve, reject) => {
      let unsubscribe: () => void = () => undefined;
      const timer = setTimeout(() => { unsubscribe(); reject(new Error("Server did not confirm cancellation")); }, 30000);
      unsubscribe = attached.session.onChange(change => {
        if (change.type === "error" || (change.type === "snapshot" && !change.snapshot.control.canStop)) {
          clearTimeout(timer); unsubscribe();
          if (change.type === "error") reject(change.error); else resolve();
        }
      }, false);
      if (!attached.session.snapshot.control.canStop) { clearTimeout(timer); unsubscribe(); resolve(); }
    });
  }
  async sessionClose(params: { sessionId: string }) {
    this.ready(true);
    return this.mutate(params.sessionId, async () => {
      const attached = this.sessions.get(params.sessionId);
      if (!attached) return {};
      attached.closing = true;
      attached.active?.abort(new DOMException("Session closed", "AbortError"));
      for (const controller of attached.interactions.values()) controller.abort();
      // 服务端关闭生命周期统一停止任务并清理资源；先完成它，再回收本地提示请求。
      try { await attached.session.close({ cancelRunning: true }); }
      catch (error) { attached.closing = false; throw error; }
      attached.unsubscribe();
      await attached.turn?.catch(() => undefined);
      for (const controller of attached.interactions.values()) controller.abort();
      this.sessions.delete(params.sessionId);
      if (!this.transportError) await this.flush();
      return {};
    });
  }
  async sessionDelete(params: { sessionId: string }) {
    this.ready();
    return this.mutate(params.sessionId, async () => {
      let attached = this.sessions.get(params.sessionId);
      if (!attached) {
        await this.sessionList({});
        const cwd = this.locations.get(params.sessionId);
        if (!cwd) throw RequestError.sessionNotFound(params.sessionId);
        const session = await this.core.loadSession(cwd, params.sessionId);
        attached = this.attach(session, false);
      }
      attached.active?.abort(new DOMException("Session deleted", "AbortError"));
      for (const controller of attached.interactions.values()) controller.abort();
      await attached.turn?.catch(() => undefined);
      if (attached.session.snapshot.control.canStop) await this.stopAndWait(attached);
      await attached.session.delete();
      attached.unsubscribe();
      for (const controller of attached.interactions.values()) controller.abort();
      this.sessions.delete(params.sessionId);
      this.locations.delete(params.sessionId);
      await this.flush();
      return {};
    });
  }
  async sessionFork(params: ProtocolObject) {
    this.ready();
    const cwd = absolutePath(params.cwd);
    const options = this.lifecycleOptions({ ...params, cwd });
    if (typeof params.sessionId !== "string" || !params.sessionId) throw RequestError.invalidParams(undefined, "sessionId is required");
    return this.mutate(params.sessionId, async () => {
      let attached = this.sessions.get(params.sessionId);
      let temporary: AcpSession | undefined;
      if (attached?.active) throw new RequestError(-32003, "Cannot fork a session with an active prompt");
      if (attached && attached.session.cwd !== cwd) throw RequestError.invalidParams(undefined, "Session cwd does not match");
      const source = attached?.session ?? (temporary = await this.core.loadSession(cwd, params.sessionId));
      try {
        const rowId = params._meta?.zcode?.rowId;
        if (rowId !== undefined && (!Number.isSafeInteger(rowId) || rowId < 0)) throw RequestError.invalidParams(undefined, "Invalid fork rowId");
        const child = !source.rows.length && rowId === undefined
          ? await this.core.createSession(cwd, { ...options, mode: effectiveMode(source.snapshot), model: this.selection(source.snapshot) })
          : await source.fork(rowId);
        try {
          const loaded = await this.core.loadSession(cwd, child.id, options);
          const state = this.attach(loaded, true);
          state.projector.seed(loaded.rows);
          this.commands(loaded.id);
          await this.flush();
          return { sessionId: loaded.id, ...this.sessionState(loaded) };
        } catch (error) {
          this.sessions.get(child.id)?.unsubscribe();
          this.sessions.delete(child.id);
          this.locations.delete(child.id);
          await child.delete().catch(() => child.close().catch(() => undefined));
          throw error;
        }
      } finally { await temporary?.detach(); }
    });
  }
  async listModels() { this.ready(); return this.core.models(); }
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    this.disposal = this.disposeResources();
    return this.disposal;
  }
  private async disposeResources(): Promise<void> {
    this.failOutput(new Error("ACP connection closed"));
    for (const attached of this.sessions.values()) {
      // 编辑器断开时分离本地视图，服务端继续执行活动任务。
      attached.unsubscribe();
      for (const controller of attached.interactions.values()) controller.abort();
    }
    await this.core.dispose();
    await Promise.allSettled([...this.sessions.values()].map(attached => attached.turn?.catch(() => undefined)));
    this.sessions.clear();
  }
}
