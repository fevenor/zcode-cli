import { RequestError, type ClientCapabilities, type InitializeRequest, type InitializeResponse, type NewSessionRequest, type LoadSessionRequest, type ResumeSessionRequest, type PromptRequest, type PromptResponse, type SessionConfigOption, type SessionUpdate, type ListSessionsRequest, type ListSessionsResponse } from "@agentclientprotocol/sdk";
import { ClientCore, CLIENT_VERSION, effectiveMode, type ClientSession, type Mode, type ModelSelection, type ModelOption, type ProtocolObject, type SessionOptions, type Snapshot } from "@zcode-cli/server-client";
import { absolutePath, mcpServers, promptInput, type ClientRequests } from "./content.js";
import { SessionProjector } from "./projection.js";
import { requestInteraction } from "./interactions.js";

export interface AcpOptions { dataDir?: string; mode?: Mode; model?: ModelSelection }
export type AcpCore = Pick<ClientCore, "connect" | "models" | "createSession" | "loadSession" | "listSessions" | "dispose">;
export type AcpSession = Pick<ClientSession, "id" | "cwd" | "snapshot" | "rows" | "onChange" | "submit" | "cancel" | "compact" | "command" | "setMode" | "setModel" | "resolveInteraction" | "history" | "close" | "detach" | "delete" | "fork" | "upload">;
interface AttachedSession {
  session: AcpSession;
  projector: SessionProjector;
  unsubscribe: () => void;
  stream: boolean;
  config: string;
  mode: string;
  active?: AbortController;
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
  private outgoing: Promise<void> = Promise.resolve();
  private transportError?: unknown;
  notify: (method: string, params: unknown) => Promise<void> = async () => undefined;
  clientRpc: ClientRequests = { request: async method => { throw RequestError.methodNotFound(method); } };

  constructor(options: AcpOptions = {}, core?: AcpCore) { this.core = core ?? new ClientCore(options); }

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

  private ready(): void {
    if (!this.initialized) throw RequestError.invalidRequest(undefined, "initialize must complete first");
    if (this.disposed) throw RequestError.invalidRequest(undefined, "Connection is closing");
  }
  private get(id: string): AttachedSession {
    this.ready();
    const attached = this.sessions.get(id);
    if (!attached) throw RequestError.sessionNotFound(id);
    return attached;
  }
  private async refreshModels(): Promise<void> { this.catalog = (await this.core.models()).models; }
  private emit(id: string, update: SessionUpdate): void {
    this.outgoing = this.outgoing.then(() => this.notify("session/update", { sessionId: id, update })).catch(error => { this.transportError = error; });
  }
  async flush(): Promise<void> {
    await this.outgoing;
    if (this.transportError) throw this.transportError;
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
        void this.notice(session.id, `Server connection error: ${change.error.message}`).catch(() => undefined);
      } else if (change.type === "snapshot" && attached.stream) this.project(attached, change.snapshot);
    }, false);
    return attached;
  }
  private project(attached: AttachedSession, snapshot: Snapshot): void {
    const { session, projector } = attached;
    if (!attached.active) this.observeInteractions(attached, snapshot);
    for (const update of [...projector.project(snapshot.rows.window), ...projector.state(snapshot)]) this.emit(session.id, update);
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
    return { mcpServers: mcpServers(params.mcpServers ?? [], params.cwd), additionalDirectories: (params.additionalDirectories ?? []).map(path => absolutePath(path, "additionalDirectories")) };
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
    const session = await this.core.createSession(params.cwd, options);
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
          for (const update of attached.projector.project(await session.history(), true)) this.emit(session.id, update);
        } else attached.projector.seed(session.rows);
        attached.stream = true;
        this.project(attached, session.snapshot);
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
    if (attached.active) throw new RequestError(-32003, "A prompt is already active in this session");
    if (attached.session.snapshot.control.canStop) throw new RequestError(-32003, "Session already has a running turn");
    const controller = new AbortController();
    attached.active = controller;
    const signal = requestSignal ? AbortSignal.any([controller.signal, requestSignal]) : controller.signal;
    const operation = this.prompt(attached, params, signal);
    attached.turn = operation;
    try { return await operation; }
    finally { if (attached.active === controller) { attached.active = undefined; attached.turn = undefined; } }
  }
  private async prompt(attached: AttachedSession, params: PromptRequest, signal: AbortSignal): Promise<PromptResponse> {
    const { session } = attached;
    try {
      const input = await promptInput(params.prompt, session, this.capabilities, this.clientRpc, signal);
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
      const result = await session.submit(input, { signal, onInteraction: (interaction, interactionSignal) => requestInteraction(session.id, interaction, this.capabilities, this.clientRpc, async update => { this.emit(session.id, update); await this.flush(); }, interactionSignal) });
      this.project(attached, result.snapshot);
      await this.flush();
      return { stopReason: result.status === "cancelled" ? "cancelled" : "end_turn" };
    } catch (error) {
      if (signal.aborted && error instanceof Error && error.name === "AbortError") { await this.flush(); return { stopReason: "cancelled" }; }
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
    this.ready();
    return this.mutate(params.sessionId, async () => {
      const attached = this.sessions.get(params.sessionId);
      if (!attached) return {};
      attached.active?.abort(new DOMException("Session closed", "AbortError"));
      for (const controller of attached.interactions.values()) controller.abort();
      await attached.turn?.catch(() => undefined);
      if (attached.session.snapshot.control.canStop) await this.stopAndWait(attached);
      await attached.session.close();
      attached.unsubscribe();
      for (const controller of attached.interactions.values()) controller.abort();
      this.sessions.delete(params.sessionId);
      await this.flush();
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
    for (const attached of this.sessions.values()) {
      attached.active?.abort(new DOMException("ACP connection closed", "AbortError"));
      for (const controller of attached.interactions.values()) controller.abort();
    }
    await Promise.allSettled([...this.sessions.values()].map(async attached => {
      if (attached.active) await attached.turn?.catch(() => undefined);
      attached.unsubscribe();
    }));
    this.sessions.clear();
    await this.core.dispose();
  }
}
