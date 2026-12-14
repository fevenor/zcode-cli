import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ClientCore, effectiveMode, type ClientSession, type Mode, type ModelSelection, type ModelOption,
  type PromptInput, type ConversationRow, type ProtocolObject, type Snapshot,
} from "@zcode-cli/server-client";
import type {
  TuiOptions, TuiSubmitPrompt, TuiSubmitPromptResult, TuiPromptInput, TuiModelOption,
  TuiSendInput, TuiSetMode, TuiReadSubagents, TuiReadSubagentTranscript,
  TuiListWorkflowRuns, TuiReplayWorkflowRuns, TuiListMcpServers,
} from "@zcode/tui";
import type { SessionEvent } from "@zcode/contracts";
import { FrameToEventMapper, restoreRows } from "./events-map.js";
import { commandHelp, parseSlash, SLASH_COMMANDS } from "./commands.js";
import { clipboardWriter, readClipboardImage, runFile, workspacePathSuggestions } from "./local.js";
import { requestInteraction } from "./interactions.js";
import { initPrompt, workflowPrompt } from "./builtin-prompts.js";

export interface HostOptions {
  dataDir?: string;
  mode?: Mode;
  model?: ModelSelection;
  locale?: "zh-CN" | "en-US";
  theme?: "auto" | "dark" | "light";
  core?: ClientCore;
  stdout?: NodeJS.WriteStream;
  onExit?: () => void;
}
type SubmitOptions = Parameters<TuiSubmitPrompt>[1];
const MODES: Mode[] = ["guarded", "plan", "build", "edit", "yolo"];
const listFrom = (value: any, ...keys: string[]): any[] => Array.isArray(value) ? value : keys.map(k => value?.[k]).find(Array.isArray) ?? [];
const printable = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value, null, 2);

/** The host owns UI state only. Connection, correlation and admission belong to ClientCore. */
export class TuiHost {
  readonly core: ClientCore;
  readonly cwd: string;
  private session?: ClientSession;
  private detachEvents?: () => void;
  private mapper = new FrameToEventMapper();
  private sinks = new Set<(event: SessionEvent) => void>();
  private mode: Mode;
  private selection?: ModelSelection;
  private models: ModelOption[] = [];
  private locale: "zh-CN" | "en-US";
  private theme: "auto" | "dark" | "light";
  private connected?: Promise<void>;
  private sessionList: ProtocolObject[] = [];
  private historyInputs: Array<{ text: string; attachments?: any[] }> = [];
  private transcriptRows = new Map<number, ConversationRow>();
  private connectionState = "connected";
  private permissionHandler?: SubmitOptions["requestPermission"];
  private ongoingInteractions = new Map<string, AbortController>();
  private interactionController = new AbortController();
  private shutdown = new AbortController();
  private workflowCursor = new Map<string, number>();
  private workflowRefresh?: Promise<void>;
  private submitting = false;
  private rewindPreview?: { rowId: number; revision: number; epoch: string };
  private runtimeSinks = new Set<(state: { busy: boolean; activeTurnId?: string }) => void>();
  readonly listWorkspacePathSuggestions: NonNullable<TuiOptions["listWorkspacePathSuggestions"]>;
  readonly readClipboardImage = readClipboardImage;
  readonly writeClipboardText: NonNullable<TuiOptions["writeClipboardText"]>;

  constructor(cwd = process.cwd(), private readonly options: HostOptions = {}) {
    this.cwd = path.resolve(cwd);
    this.core = options.core ?? new ClientCore({ dataDir: options.dataDir, mode: options.mode, model: options.model });
    this.mode = options.mode ?? "guarded";
    this.selection = options.model;
    this.locale = options.locale ?? "zh-CN";
    this.theme = options.theme ?? "auto";
    this.listWorkspacePathSuggestions = workspacePathSuggestions(this.cwd);
    this.writeClipboardText = clipboardWriter(options.stdout ?? process.stdout);
  }

  private connect(): Promise<void> {
    if (!this.connected) this.connected = (async () => {
      await this.core.connect();
      const catalog = await this.core.models();
      this.models = catalog.models;
      this.selection ??= catalog.preferredSelection ?? catalog.effectiveSelection;
    })().catch(error => { this.connected = undefined; throw error; });
    return this.connected;
  }
  private metadata(): Omit<TuiSubmitPromptResult, "response"> {
    const config = this.session?.snapshot.config;
    const selection = config?.modelSelection ?? (config?.model ? { providerId: config.provider, modelId: config.model, options: { reasoningLevel: config.thought } } : this.selection);
    return { sessionId: this.session?.id, mode: this.session ? effectiveMode(this.session.snapshot) : this.mode,
      model: selection ? `${selection.providerId}/${selection.modelId}` : "未选择模型",
      thoughtLevel: selection?.options?.reasoningLevel ?? "", locale: this.locale, theme: this.theme,
      effortOptions: this.effortOptions(selection), loginRequired: false };
  }
  private result(response = "", extra: Partial<TuiSubmitPromptResult> = {}): TuiSubmitPromptResult { return { ...this.metadata(), response, ...extra }; }
  private effortOptions(selection = this.selection) {
    return (this.models.find(m => m.providerId === selection?.providerId && m.modelId === selection?.modelId)?.reasoningLevels ?? []).map(id => ({ id, label: id }));
  }
  getMainSessionId = (): string | undefined => this.session?.id;
  isSessionBusy = (): boolean => Boolean(this.session?.snapshot.control.canStop);
  cancelActiveTurn = async (): Promise<void> => { await this.session?.cancel(); };
  registerPermissionHandler = (handler: NonNullable<SubmitOptions["requestPermission"]>): (() => void) => {
    this.permissionHandler = handler; void this.resolvePendingInteractions();
    return () => { if (this.permissionHandler === handler) this.permissionHandler = undefined; };
  };
  subscribeRuntimeState = (sink: (state: { busy: boolean; activeTurnId?: string }) => void): (() => void) => {
    this.runtimeSinks.add(sink); sink(this.runtimeState()); return () => this.runtimeSinks.delete(sink);
  };
  private runtimeState() { return { busy: this.isSessionBusy(), activeTurnId: this.session?.rows.findLast(r => r.kind === "turnHeader" && r.state === "running")?.turnId }; }
  subscribeSessionEvents = (sink: (event: SessionEvent) => void): (() => void) => { this.sinks.add(sink); return () => this.sinks.delete(sink); };
  private emit = (event: SessionEvent): void => { for (const sink of this.sinks) sink(event); };
  private notice(message: string): void {
    this.emit({ id: crypto.randomUUID(), sessionId: this.session?.id ?? "z-cli", type: "model_error", payload: { error: { message } }, timestamp: new Date(), traceId: "z-cli", sequenceNumber: 0 } as SessionEvent);
  }
  private attach(session: ClientSession, restored = false): void {
    this.detachEvents?.();
    this.interactionController.abort();
    this.interactionController = new AbortController();
    for (const controller of this.ongoingInteractions.values()) controller.abort();
    this.ongoingInteractions.clear();
    this.session = session;
    this.mapper.reset();
    this.workflowCursor.clear();
    if (!restored) this.transcriptRows.clear();
    const firstLoaded = this.transcriptRows.keys().next().value;
    this.detachEvents = session.onChange(change => {
      if (this.session !== session) return;
      if (change.type === "error") { if (!change.detached) this.notice(change.error.message); return; }
      if (change.type === "connection") { this.connectionState = change.state; if (change.state === "reconnecting") this.notice("与服务端的连接中断，正在重连；输入将在连接恢复后由服务端确认。"); return; }
      this.mode = effectiveMode(change.snapshot);
      this.selection = change.snapshot.config.modelSelection ?? { providerId: change.snapshot.config.provider, modelId: change.snapshot.config.model, options: { reasoningLevel: change.snapshot.config.thought } };
      // 服务端的订阅窗口和用户已读的历史页不一定重合。逐行更新，翻页时才整理显示顺序。
      for (const id of change.removedRowIds ?? []) this.transcriptRows.delete(id);
      for (const row of change.changedRows ?? change.snapshot.rows.window) {
        if (firstLoaded !== undefined && row.rowId < firstLoaded && !this.transcriptRows.has(row.rowId)) continue;
        this.transcriptRows.set(row.rowId, row);
      }
      this.mapper.mapSnapshot(change.snapshot, this.emit, change.replay, change.changedRows, change.removedRowIds, change.rowAppends);
      for (const sink of this.runtimeSinks) sink(this.runtimeState());
      void this.resolvePendingInteractions();
      if (change.snapshot.workflowRuns && change.previous?.workflowRuns !== change.snapshot.workflowRuns) void this.refreshWorkflowEvents();
    });
  }
  private async active(): Promise<ClientSession> {
    await this.connect();
    if (!this.session) this.attach(await this.core.createSession(this.cwd, { mode: this.mode, model: this.selection }));
    return this.session!;
  }
  private requireSession(): ClientSession { if (!this.session) throw new Error("当前没有会话；先发送消息或使用 /new。"); return this.session; }
  private async replaceSession(next: ClientSession): Promise<TuiSubmitPromptResult> {
    const old = this.session;
    const recent = next.rows.length >= 400 || next.snapshot.rows.totalCount === next.rows.length
      ? next.rows.slice(-400) : await next.historyPage(undefined, 400);
    this.transcriptRows = new Map(recent.map(row => [row.rowId, row]));
    this.attach(next, true);
    const rows = [...this.transcriptRows.values()];
    this.historyInputs = rows.filter(r => r.kind === "userInput" && r.origin === "realUser").map(r => ({ text: r.text ?? "" }));
    if (old && old !== next) {
      if (old.owned && !old.snapshot.control.canStop && !old.snapshot.backgroundWorks.some(w => w.status === "running")) await old.close();
      else await old.detach();
    }
    return this.result("", { resetSessionProjection: true, restoredMessages: restoreRows(rows), projection: this.contextUsage(next.snapshot) });
  }
  private async releaseBeforeSwitch(): Promise<string> {
    const old = this.session;
    if (!old) return "";
    const running = old.snapshot.control.canStop || old.snapshot.backgroundWorks.some(w => ["running", "pending"].includes(w.status));
    if (running) await old.detach(); else await old.close();
    this.detachEvents?.(); this.detachEvents = undefined;
    this.session = undefined; this.mapper.reset();
    this.interactionController.abort();
    return running ? `原会话 ${old.id} 的后台任务继续运行。使用 /close ${old.id} 可停止并释放它。` : "";
  }
  private contextUsage(snapshot: Snapshot) { return { contextUsed: snapshot.usage?.contextWindow?.usedTokens ?? 0, contextWindow: snapshot.usage?.contextWindow?.maxTokens ?? 0 }; }

  async loadStartupOptions(resumeSessionId?: string): Promise<NonNullable<Awaited<ReturnType<NonNullable<TuiOptions["loadStartupOptions"]>>>> & { initialResult?: TuiSubmitPromptResult }> {
    await this.connect();
    const initialResult = resumeSessionId ? await this.replaceSession(await this.core.loadSession(this.cwd, resumeSessionId)) : undefined;
    let workspaceGitBranch: string | undefined;
    try { workspaceGitBranch = (await runFile("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: this.cwd, timeout: 3000 })).stdout.trim(); } catch { /* Non-git workspace. */ }
    const metadata = this.metadata();
    return { initialMode: metadata.mode, initialModel: metadata.model, initialThoughtLevel: metadata.thoughtLevel,
      initialResult, locale: this.locale, theme: this.theme, loginRequired: false,
      modelOptions: await this.listModelOptions(), effortOptions: metadata.effortOptions,
      slashCommands: SLASH_COMMANDS, workspaceGitBranch };
  }

  listModelOptions = async (): Promise<readonly TuiModelOption[]> => {
    await this.connect();
    return this.models.map(m => ({ ref: { providerId: m.providerId, modelId: m.modelId }, label: m.name || m.modelId, providerLabel: m.providerName,
      contextWindow: m.contextWindow ?? m.config?.properties?.contextWindow ?? m.properties?.contextWindow,
      reasoning: m.reasoningLevels.length ? { levels: m.reasoningLevels.map(value => ({ value, label: value })), defaultLevel: m.reasoningLevels.includes(this.selection?.options?.reasoningLevel ?? "") ? this.selection?.options?.reasoningLevel : m.defaultReasoningLevel } : undefined,
      properties: m.config?.properties ?? m.properties ?? {} } as TuiModelOption));
  };
  setMode: TuiSetMode = async mode => {
    if (!MODES.includes(mode as Mode)) throw new Error(`无效模式 ${mode}；可用：${MODES.join(", ")}`);
    await this.connect();
    if (this.session) await this.session.setMode(mode as Mode);
    this.mode = mode as Mode;
    return { mode: this.mode, response: `模式已切换：${mode}` };
  };
  private async selectModel(selection: ModelSelection): Promise<TuiSubmitPromptResult> {
    await this.connect();
    const model = this.models.find(m => m.providerId === selection.providerId && m.modelId === selection.modelId);
    if (!model) throw new Error(`模型不在服务端目录中：${selection.providerId}/${selection.modelId}`);
    if (selection.options?.reasoningLevel && !model.reasoningLevels.includes(selection.options.reasoningLevel)) throw new Error(`模型不支持档位 ${selection.options.reasoningLevel}；可用：${model.reasoningLevels.join(", ") || "无"}`);
    if (this.session) await this.session.setModel(selection);
    this.selection = selection;
    return this.result(`模型已选择：${selection.providerId}/${selection.modelId}${selection.options?.reasoningLevel ? ` (${selection.options.reasoningLevel})` : ""}`);
  }

  submitPrompt: TuiSubmitPrompt = async (prompt, options) => {
    this.permissionHandler = options.requestPermission ?? this.permissionHandler;
    const text = typeof prompt === "string" ? prompt : prompt.text;
    const parsed = parseSlash(text);
    if (parsed) {
      if (!parsed.known) throw new Error(`未知命令 /${parsed.name}；使用 /help 查看可用命令。`);
      if (typeof prompt !== "string" && prompt.attachments?.length) throw new Error("斜杠命令不能携带附件；请单独发送附件。");
      return this.command(parsed.name, parsed.args, prompt, options);
    }
    if (!text.trim() && (typeof prompt === "string" || !prompt.attachments?.length)) throw new Error("消息不能为空。");
    const session = await this.active();
    if (typeof prompt !== "string" && prompt.modelSelection) await this.selectModel(prompt.modelSelection);
    const input = await this.prepareInput(prompt, session, options.abortSignal);
    this.remember(prompt);
    // The permanent sink owns events. Passing onEvent as well would duplicate projection.
    this.submitting = true;
    try {
      const result = await session.submit(input, { signal: options.abortSignal,
        onInteraction: (interaction, signal) => requestInteraction(interaction, session.id, this.mode, this.permissionHandler, signal) });
      return this.result("", { projection: this.contextUsage(result.snapshot) });
    } finally { this.submitting = false; void this.resolvePendingInteractions(); }
  };

  sendInput: TuiSendInput = async (prompt, options) => {
    this.permissionHandler = options.requestPermission ?? this.permissionHandler;
    const text = typeof prompt === "string" ? prompt : prompt.text;
    const parsed = parseSlash(text);
    if (parsed) {
      if (!parsed.known) throw new Error(`未知命令 /${parsed.name}。`);
      return { kind: "command_result", result: await this.command(parsed.name, parsed.args, prompt, { ...options, abortSignal: options.abortSignal ?? new AbortController().signal }) };
    }
    const session = await this.active();
    if (typeof prompt !== "string" && prompt.modelSelection) await this.selectModel(prompt.modelSelection);
    const input = await this.prepareInput(prompt, session, options.abortSignal);
    this.remember(prompt);
    const ack = await session.sendInput({ ...input, delivery: options.delivery === "steer_active_turn" ? "guide" : "queue" });
    const pending = session.snapshot.queue.items?.find((q: any) => q.sourceCommandId === ack.commandId || q.queueItemId === ack.result?.inputId);
    if (ack.status === "noop") throw new Error(`输入未接收：${ack.reasonCode ?? "noop"}`);
    if (ack.result?.delivery === "guide" || ack.result?.delivery === "startNow") return { kind: "command_result", result: this.result(ack.result.delivery === "guide" ? "指导输入已交给当前轮。" : "输入已开始执行。") };
    if (ack.result?.delivery !== "queue" && !pending) throw new Error("服务端未确认输入投递方式；请使用 /status 检查状态。");
    const pendingInputId = pending?.queueItemId ?? ack.result?.queueItemId ?? ack.result?.inputId ?? ack.commandId;
    if (!pendingInputId) throw new Error("服务端未返回输入身份，不能确认排队结果。");
    return { kind: "queued", pendingInputId, queueLength: session.snapshot.queue.items?.length || 1 } as Awaited<ReturnType<TuiSendInput>>;
  };
  private remember(prompt: TuiPromptInput): void {
    const entry = typeof prompt === "string" ? { text: prompt } : { text: prompt.text, attachments: prompt.attachments };
    if (this.historyInputs.at(-1)?.text !== entry.text) this.historyInputs.push(entry);
    if (this.historyInputs.length > 500) this.historyInputs.shift();
  }
  recallPreviousInput = async (skip = 0) => this.historyInputs.at(-1 - skip) ?? null;

  private async prepareInput(prompt: TuiPromptInput, session: ClientSession, signal?: AbortSignal): Promise<PromptInput> {
    if (typeof prompt === "string") return { text: prompt };
    const attachments = [];
    for (const attachment of prompt.attachments ?? []) {
      signal?.throwIfAborted();
      if (attachment.type === "url" && attachment.path && /^https?:/i.test(attachment.path)) throw new Error("URL 请直接写入消息；附件上传需要本地文件。");
      const source = attachment.content ?? attachment.path ?? "";
      const match = /^data:([^;,]+);base64,([\s\S]+)$/u.exec(source);
      let data: Buffer, mime: string, fileName: string;
      if (match) { data = Buffer.from(match[2], "base64"); mime = match[1]; fileName = `clipboard.${mime.split("/")[1] || "bin"}`; }
      else {
        const file = source.startsWith("file:") ? fileURLToPath(source) : path.resolve(this.cwd, source);
        if (!source) throw new Error("附件缺少路径或数据。");
        const info = await stat(file);
        if (!info.isFile()) throw new Error(`附件不是文件：${source}`);
        if (info.size > 32 * 1024 * 1024) throw new Error(`附件超过 32 MiB：${source}`);
        data = await readFile(file); fileName = path.basename(file);
        mime = ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".pdf": "application/pdf" } as Record<string, string>)[path.extname(file).toLowerCase()] ?? "text/plain";
      }
      attachments.push(await session.upload({ data, mime, fileName }, signal));
    }
    return { text: prompt.text, ...(attachments.length ? { attachments } : {}) };
  }

  private async command(name: string, args: string, prompt: TuiPromptInput, options: SubmitOptions): Promise<TuiSubmitPromptResult> {
    if (["new", "resume", "fork", "rewind"].includes(name) && this.isSessionBusy()) throw new Error("当前会话仍在执行；请先按 Esc 停止，再切换会话或恢复文件。");
    const [action, ...words] = args.split(/\s+/u);
    switch (name) {
      case "help": return this.result(commandHelp(args));
      case "exit": this.options.onExit?.(); return this.result("正在退出。");
      case "new": {
        if (args) throw new Error(commandHelp(name));
        await this.connect();
        const notice = await this.releaseBeforeSwitch();
        const result = await this.replaceSession(await this.core.createSession(this.cwd, { mode: this.mode, model: this.selection }));
        return { ...result, response: notice };
      }
      case "close": return this.closeSessionCommand(args, options);
      case "older": {
        if (args) throw new Error(commandHelp(name));
        const session = this.requireSession();
        const oldest = this.transcriptRows.keys().next().value;
        if (oldest === undefined) return this.result("已到会话记录的开头。");
        const older = await session.historyPage(oldest, 200);
        if (session !== this.session || oldest !== this.transcriptRows.keys().next().value) throw new Error("会话记录已变化，请重新载入。");
        if (!older.length) return this.result("已到会话记录的开头。");
        const rows = [...older, ...this.transcriptRows.values()];
        this.transcriptRows = new Map(rows.map(row => [row.rowId, row]));
        this.historyInputs = rows.filter(row => row.kind === "userInput" && row.origin === "realUser").slice(-500).map(row => ({ text: row.text ?? "" }));
        return this.result("", { resetSessionProjection: true, restoredMessages: restoreRows(rows), projection: this.contextUsage(session.snapshot) });
      }
      case "resume": {
        await this.connect();
        if (!args) {
          this.sessionList = await this.core.listSessions(this.cwd);
          return this.result("", { selection: { title: "恢复会话", prompt: "选择会话；输入文字筛选，Enter 打开，Esc 取消。", emptyMessage: "当前工作区没有会话。", filterable: true,
            items: this.sessionList.map(s => ({ id: s.sessionId, command: `/resume ${s.sessionId}`, primary: s.title || s.sessionId, secondary: s.sessionId, meta: s.updatedAt ? new Date(s.updatedAt).toLocaleString() : s.status, keywords: [s.sessionId, s.title ?? ""] })) } });
        }
        if (!this.sessionList.length) this.sessionList = await this.core.listSessions(this.cwd);
        const exact = this.sessionList.find(s => s.sessionId === args);
        const hits = exact ? [exact] : this.sessionList.filter(s => s.sessionId.startsWith(args));
        if (hits.length > 1) throw new Error("会话 ID 前缀不唯一；使用 /resume 从列表选择。");
        if (hits.length !== 1) throw new Error("找不到该会话；使用 /resume 刷新列表。");
        if (this.session && hits[0].sessionId === this.session.id) return this.replaceSession(this.session);
        const notice = await this.releaseBeforeSwitch();
        return { ...await this.replaceSession(await this.core.loadSession(this.cwd, hits[0].sessionId)), response: notice };
      }
      case "mode": case "permissions": {
        if (args) await this.setMode(args as Mode);
        return this.result(args ? `模式已切换：${this.mode}` : `当前模式：${this.mode}\n可用：${MODES.join(", ")}\n用 /mode <mode> 切换；guarded 会请求工具审批。`);
      }
      case "model": {
        await this.connect();
        if (typeof prompt !== "string" && prompt.modelSelection) return this.selectModel(prompt.modelSelection);
        if (!args) return this.result("", { modelOptions: await this.listModelOptions(), selection: { title: "选择模型", prompt: "选择提供方与模型", filterable: true, emptyMessage: "服务端没有配置模型；请在 ZCode 桌面端添加提供方。",
          items: this.models.map(m => ({ id: `${m.providerId}/${m.modelId}`, command: `/model ${m.providerId}/${m.modelId}`, primary: m.name || m.modelId, secondary: m.providerName, keywords: [m.providerId, m.modelId] })) } });
        const model = this.models.find(m => `${m.providerId}/${m.modelId}` === args);
        if (!model) throw new Error("模型 ID 不匹配；请用 /model 从服务端目录选择。");
        return this.selectModel({ providerId: model.providerId, modelId: model.modelId });
      }
      case "effort": {
        await this.connect();
        const selection = this.selection;
        if (!selection) throw new Error("请先使用 /model 选择模型。");
        const levels = this.effortOptions(selection);
        if (!levels.length) throw new Error("当前模型没有可配置的推理档位。");
        if (!args) return this.result("", { selection: { title: "推理档位", prompt: "选择当前模型支持的档位", emptyMessage: "无可用档位", items: levels.map(l => ({ id: l.id, primary: l.label, command: `/effort ${l.id}` })) } });
        return this.selectModel({ ...selection, options: { reasoningLevel: args } });
      }
      case "compact": return this.compact(args, options);
      case "fork": case "rewind": return this.checkpointCommand(name, args);
      case "locale": {
        if (!args) return this.result("界面语言：/locale zh-CN 或 /locale en-US");
        if (!["zh-CN", "en-US"].includes(args)) throw new Error(commandHelp(name));
        this.locale = args as typeof this.locale; return this.result(`语言已切换：${args}`);
      }
      case "theme": {
        if (!["auto", "light", "dark"].includes(args)) throw new Error(commandHelp(name));
        this.theme = args as typeof this.theme; return this.result(`主题已切换：${args}`);
      }
      case "status": case "diagnostics": {
        await this.connect();
        return this.result([`工作区：${this.cwd}`, `会话：${this.session?.id ?? "未创建"}`, `连接：${this.connectionState}`, `模式：${this.mode}`, `模型：${this.metadata().model}`, `推理档位：${this.metadata().thoughtLevel || "默认"}`, this.session ? `上下文：${this.session.snapshot.usage?.contextWindow?.usedTokens ?? "?"} / ${this.session.snapshot.usage?.contextWindow?.maxTokens ?? "?"} tokens\n队列：${this.session.snapshot.queue.items?.length ?? 0}，自动发送：${this.session.snapshot.queue.autoDrain}` : "", name === "diagnostics" ? `服务端模型数：${this.models.length}\n终端：${process.env.TERM ?? "unknown"}\n剪贴板：系统工具或 OSC 52；图片粘贴需要 wl-paste/xclip。` : ""].filter(Boolean).join("\n"));
      }
      case "mcp": {
        if (args && !["list", "status"].includes(args)) throw new Error(commandHelp(name));
        return this.result(printable(await this.listMcpServers()));
      }
      case "skill": {
        await this.connect();
        const catalog = await this.core.workspaceQuery(this.cwd, "getSkillReferenceCatalog", {});
        const skills = listFrom(catalog, "skills", "items", "references");
        if (args) {
          const skill = skills.find(s => s.name === action || s.id === action);
          if (!skill) throw new Error("未找到技能；使用 /skill 查看服务端目录。");
          return this.submitPrompt(`The user invoked /skill ${args}. Use the Skill tool to load the available skill ${JSON.stringify(skill.name)} (${JSON.stringify(skill.id)}), then follow its instructions.${words.length ? `\nUser task:\n${words.join(" ")}` : ""}`, options);
        }
        return this.result(skills.length ? skills.map(s => `${s.name ?? s.id} — ${s.description ?? ""}${s.path ? `\n${s.path}` : ""}`).join("\n") : printable(catalog));
      }
      case "plugins": {
        await this.connect();
        if (!args || action === "list") return this.result(printable(await this.core.workspaceQuery(this.cwd, "listPlugins", {})));
        if (!["enable", "disable"].includes(action) || words.length !== 1) throw new Error(commandHelp(name));
        return this.result(printable(await (await this.active()).query("setPluginEnabled", { pluginId: words[0], enabled: action === "enable" })));
      }
      case "workflow": {
        if (!args || action === "list") { await this.connect(); return this.result(printable(await this.core.workspaceQuery(this.cwd, "listSavedWorkflows", {}))); }
        if (action !== "run") return this.submitPrompt(workflowPrompt(args), options);
        if (!words.length) throw new Error(commandHelp(name));
        await (await this.active()).command("startSavedWorkflow", { name: words[0], ...(words.length > 1 ? { args: words.slice(1).join(" ") } : {}) });
        return this.result(`已提交工作流：${words[0]}；进度见后台任务。`);
      }
      case "dwf": case "background": {
        if (!args || action === "list") return this.result(printable(name === "dwf" ? await this.listWorkflowRuns() : this.requireSession().snapshot.backgroundWorks));
        if (!words[0] || !["cancel", "resume"].includes(action) || (name === "background" && action === "resume")) throw new Error(commandHelp(name));
        await this.requireSession().command(action === "cancel" ? "cancelBackgroundWork" : "resumeWorkflowRun", { workId: words[0] });
        return this.result(`已提交${action === "cancel" ? "停止" : "恢复"}：${words[0]}`);
      }
      case "queue": case "guide": {
        if (!this.session && name === "queue" && (!args || action === "list")) return this.result("当前没有会话或排队输入。");
        if (!this.session && name === "guide") throw new Error("没有可接收指导的运行会话；请先发送普通任务。");
        const session = await this.active();
        if (name === "queue" && (!args || action === "list")) return this.result(printable(session.snapshot.queue));
        if (name === "queue" && ["pause", "resume"].includes(args)) { await session.command("setAutoDrain", { autoDrain: args === "resume" }); return this.result(`队列自动发送已${args === "resume" ? "开启" : "暂停"}。`); }
        if (name === "queue" && action === "delete") { if (!words[0]) throw new Error(commandHelp(name)); await session.command("deleteQueueItem", { queueItemId: words[0] }); return this.result(`已删除队列输入：${words[0]}`); }
        if (!args) throw new Error(commandHelp(name));
        const ack = await session.sendInput({ text: args, delivery: name === "guide" ? "guide" : "queue" });
        if (ack.status === "noop") throw new Error(`输入未接收：${ack.reasonCode ?? "noop"}`);
        this.remember(args);
        const delivery = ack.result?.delivery;
        if (!["startNow", "queue", "guide"].includes(delivery)) throw new Error("服务端未确认输入投递方式；请用 /status 检查。");
        return this.result(`输入已${delivery === "guide" ? "交给当前轮作为指导" : delivery === "queue" ? "进入下一轮队列" : "开始执行"}。`);
      }
      case "goal": {
        if (!this.session && (!args || args === "status")) return this.result("当前没有会话目标；用 /goal <objective> 创建。");
        const session = await this.active();
        if (!args || args === "status") return this.result(printable(session.snapshot.goal ?? session.snapshot.target ?? { message: "当前没有目标。用 /goal <objective> 设置。" }));
        await session.command("sendGoalCommand", { text: `/goal ${args}`, modelSelection: this.selection });
        return this.result("目标命令已提交；状态以服务端后续事件为准。");
      }
      case "copy": {
        const text = [...this.requireSession().rows].reverse().find(r => r.kind === "assistantText")?.text;
        if (!text) throw new Error("当前会话还没有可复制的回复。");
        await this.writeClipboardText(text); return this.result("已复制最后一条回复。");
      }
      case "diff": {
        const result = await runFile("git", ["diff", "--no-ext-diff", "--no-color", "HEAD", "--"], { cwd: this.cwd, timeout: 10000, maxBuffer: 1024 * 1024 });
        return this.result(result.stdout || "没有已跟踪文件的改动。");
      }
      case "init": {
        for (const relative of [".zcode/AGENTS.md", ".agents/AGENTS.md"]) {
          if (await stat(path.join(this.cwd, relative)).then(info => info.isFile(), () => false)) return this.result(`工作区已有说明文件：${relative}。/init 沿用该文件，不创建重复的 AGENTS.md。`);
        }
        return this.submitPrompt(initPrompt(this.cwd, args), options);
      }
      case "login": case "logout": return this.authCommand(name, args);
      case "expert": throw new Error("当前 terminal-client 协议没有官方本地 expert runtime 的启动/恢复接口。可使用 /workflow <任务> 创建服务端动态工作流，或 /dwf 查看已有工作流；/expert 不会把未执行的任务伪装为成功。");
      default: throw new Error(`命令 /${name} 未实现；请使用 /help。`);
    }
  }

  private async authCommand(name: "login" | "logout", args: string): Promise<TuiSubmitPromptResult> {
    await this.connect();
    const [target, confirmation] = args.split(/\s+/);
    if (name === "login") {
      if (target === "cancel") { await this.core.auth("cancelPending"); return this.result("已取消服务端待完成的登录。"); }
      if (target === "status") {
        const completed = await this.core.auth("pollPendingOAuth");
        const active = await this.core.auth("getActiveProvider");
        if (completed?.kind === "session" || active) {
          const catalog = await this.core.models(); this.models = catalog.models;
          this.selection ??= catalog.preferredSelection ?? catalog.effectiveSelection;
          return this.result(`当前账号提供方：${active ?? completed.provider}${completed?.userInfo?.displayName ? ` (${completed.userInfo.displayName})` : ""}`, { modelOptions: await this.listModelOptions() });
        }
        return this.result("尚未完成登录。请在浏览器完成授权，再使用 /login status 检查；/login cancel 可取消。");
      }
      const providers = await this.core.auth("getProviders") as Array<{ id: string; displayName: string; enabled: boolean }>;
      if (!target) return this.result("", { selection: { title: "登录账号", prompt: "选择账号提供方；授权将在浏览器完成。", emptyMessage: "服务端没有启用的登录提供方；请在 ZCode 桌面端配置提供方。", items: providers.filter(p => p.enabled).map(p => ({ id: p.id, primary: p.displayName, command: `/login ${p.id}` })) } });
      if (!providers.some(p => p.id === target && p.enabled)) throw new Error("没有该登录提供方；使用 /login 从列表选择。");
      const flow = await this.core.auth("startOAuthWithPolling", [target]);
      if (typeof flow.authorizeUrl !== "string" || !/^https?:\/\//u.test(flow.authorizeUrl)) throw new Error("服务端未返回可用的授权网址。");
      return this.result(`请在浏览器打开以下链接完成授权：\n${flow.authorizeUrl}\n\n完成后运行 /login status；取消使用 /login cancel。`);
    }
    const provider = target || await this.core.auth("getActiveProvider");
    if (!provider) return this.result("当前没有已登录的账号。");
    if (confirmation !== "confirm") return this.result("服务端账号可能同时供桌面端和其他客户端使用。", { selection: { title: "确认退出账号", prompt: "Enter 退出，Esc 取消。", emptyMessage: "", items: [{ id: "logout", primary: provider === "all" ? "退出所有账号" : `退出 ${provider}`, command: `/logout ${provider} confirm` }] } });
    await this.core.auth(provider === "all" ? "logoutAll" : "logout", provider === "all" ? [] : [provider]);
    const catalog = await this.core.models(); this.models = catalog.models;
    return this.result("已退出服务端账号。", { modelOptions: await this.listModelOptions() });
  }

  private async closeSessionCommand(args: string, options: SubmitOptions): Promise<TuiSubmitPromptResult> {
    await this.connect();
    const [id, confirmation] = args.split(/\s+/);
    if (!id) {
      const sessions = await this.core.listSessions(this.cwd);
      return this.result("关闭运行实例会释放内存，聊天历史仍可通过 /resume 打开。", { selection: { title: "关闭会话运行实例", prompt: "选择要关闭的会话", emptyMessage: "当前工作区没有会话。", filterable: true,
        items: sessions.map(s => ({ id: s.sessionId, primary: s.title || s.sessionId, secondary: s.sessionId, meta: s.status, command: `/close ${s.sessionId}` })) } });
    }
    const session = this.session?.id === id ? this.session : await this.core.loadSession(this.cwd, id);
    const hasWork = session.snapshot.control.canStop || session.snapshot.backgroundWorks.some(w => ["running", "pending"].includes(w.status));
    if (hasWork && confirmation !== "confirm") {
      if (session !== this.session) await session.detach();
      return this.result("该会话仍有执行中的任务。停止并关闭会保留已有历史，但未完成工作会中断。", { selection: { title: "停止并关闭会话", prompt: "Enter 停止任务并关闭，Esc 取消。", emptyMessage: "", items: [{ id: "confirm", primary: `停止并关闭 ${id}`, command: `/close ${id} confirm` }] } });
    }
    if (hasWork) {
      await session.cancel();
      for (const work of session.snapshot.backgroundWorks) if (["running", "pending"].includes(work.status)) await session.command("cancelBackgroundWork", { workId: work.workId });
      await this.waitUntilIdle(session, options.abortSignal);
    }
    await session.close();
    if (session === this.session) {
      this.detachEvents?.(); this.detachEvents = undefined; this.session = undefined;
      this.mapper.reset(); this.historyInputs = []; this.interactionController.abort();
      this.transcriptRows.clear();
      for (const sink of this.runtimeSinks) sink({ busy: false });
      return this.result(`会话 ${id} 的运行实例已关闭，历史已保留。`, { resetSessionProjection: true, restoredMessages: [] });
    }
    return this.result(`会话 ${id} 的运行实例已关闭，历史已保留。`);
  }
  private waitUntilIdle(session: ClientSession, signal: AbortSignal): Promise<void> {
    signal = AbortSignal.any([signal, this.shutdown.signal]);
    const idle = () => !session.snapshot.control.canStop && !session.snapshot.backgroundWorks.some(w => ["running", "pending"].includes(w.status));
    if (idle()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = (error?: Error) => { clearTimeout(timer); unsubscribe(); signal.removeEventListener("abort", abort); error ? reject(error) : resolve(); };
      const unsubscribe = session.onChange(change => { if (change.type === "error") done(change.error); else if (idle()) done(); }, false);
      const timer = setTimeout(() => done(new Error("会话停止超时；运行实例仍保留，请稍后重试 /close。")), 60000);
      const abort = () => done(new Error("关闭操作已取消；历史和运行实例仍保留。"));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  private async compact(args: string, options: SubmitOptions): Promise<TuiSubmitPromptResult> {
    if (args) throw new Error("当前服务端 v4 compact 不接受自定义说明；使用 /compact 执行默认压缩。");
    const session = this.requireSession();
    await session.compact(options.abortSignal);
    return this.result("", { projection: this.contextUsage(session.snapshot) });
  }
  private async checkpointCommand(name: "fork" | "rewind", args: string): Promise<TuiSubmitPromptResult> {
    const session = this.requireSession();
    const rows = await session.history();
    const eligible = rows.filter(r => r.entityId && (name === "fork" ? r.actions?.canFork : r.actions?.canRewindFiles));
    if (!args) return this.result("", { selection: { title: name === "fork" ? "分叉会话" : "恢复文件", prompt: name === "fork" ? "选择分叉点" : "选择检查点；下一步显示恢复预览", emptyMessage: "没有可用的稳定回复。", filterable: true,
      items: eligible.map(r => ({ id: String(r.rowId), command: `/${name} ${r.rowId}`, primary: String(r.text ?? "").slice(0, 100) || `回复 ${r.rowId}`, secondary: String(r.rowId) })) } });
    const [id, confirmation] = args.split(/\s+/);
    const row = eligible.find(r => String(r.rowId) === id);
    if (!row) throw new Error("检查点已不存在或不可用；请重新打开选择列表。");
    if (name === "fork") return this.replaceSession(await session.fork(row.rowId));
    const target = { rowId: row.rowId, entityId: row.entityId };
    if (confirmation !== "confirm") {
      const preview = await session.query("conversationFileRewindPreviewV4", { target, baseRevision: session.snapshot.revision, baseLogEpoch: session.snapshot.logEpoch });
      this.rewindPreview = { rowId: row.rowId, revision: session.snapshot.revision, epoch: session.snapshot.logEpoch };
      return this.result(printable(preview), { selection: { title: "确认恢复文件", prompt: "核对恢复预览；Enter 执行，Esc 取消。", emptyMessage: "", items: [{ id: "confirm", primary: "按预览恢复文件", command: `/rewind ${id} confirm` }] } });
    }
    if (!this.rewindPreview || this.rewindPreview.rowId !== row.rowId || this.rewindPreview.revision !== session.snapshot.revision || this.rewindPreview.epoch !== session.snapshot.logEpoch) throw new Error("恢复预览已过期；请重新运行 /rewind 查看最新文件状态。");
    this.rewindPreview = undefined;
    await session.command("applyFileRewind", { target });
    return this.result("文件恢复命令已由服务端确认。");
  }

  listMcpServers: TuiListMcpServers = async () => {
    await this.connect();
    const result = await this.core.workspaceQuery(this.cwd, "listMcpServerStatuses", {});
    return result.statuses ?? result.servers ?? result;
  };
  readSubagents: TuiReadSubagents = async input => {
    if (!this.session) return { revision: 0, childSessionIds: [], running: [], ended: { total: 0, items: [] } };
    return await this.session.query("listSessionSubagents", input ?? {}) as Awaited<ReturnType<TuiReadSubagents>>;
  };
  readSubagentTranscript: TuiReadSubagentTranscript = async childSessionId => {
    const directory = await this.readSubagents();
    if (!directory.childSessionIds.includes(childSessionId)) throw new Error("该会话不在当前子代理目录中。");
    const child = await this.core.loadSession(this.cwd, childSessionId);
    try { const rows = await child.history(); return { sessionId: childSessionId, sequenceNumber: child.snapshot.seq, messages: restoreRows(rows), events: [], replayMessageIds: rows.filter(r => r.kind === "userInput").map(r => `row-${r.rowId}`) }; }
    finally { await child.detach(); }
  };
  cancelBackgroundTask = async (taskId: string): Promise<unknown> => this.requireSession().command("cancelBackgroundWork", { workId: taskId });
  listWorkflowRuns: TuiListWorkflowRuns = async () => {
    if (!this.session) return [];
    const result = await this.session.query("conversationWorkflowRunsV4", { limit: 100 });
    return listFrom(result, "runs");
  };
  replayWorkflowRuns: TuiReplayWorkflowRuns = async ({ excludeRunIds }) => {
    if (!this.session) return [];
    const envelopes: any[] = [];
    for (const run of await this.listWorkflowRuns()) {
      if (excludeRunIds.has(run.runId)) continue;
      let cursor = 0;
      for (let page = 0; page < 100; page++) {
        const result = await this.session.query("conversationWorkflowRunEventsV4", { runId: run.runId, afterSequence: cursor, limit: 200 });
        const events = listFrom(result, "events", "items");
        if (!events.length) break;
        for (const entry of events) envelopes.push({ runId: run.runId, toolCallId: run.toolCallId, sequence: entry.sequence, eventType: entry.type, payload: entry.payload });
        const next = result.nextSequence ?? result.lastSequence ?? events.at(-1)?.sequence ?? events.at(-1)?.seq;
        if (typeof next !== "number" || next <= cursor) break;
        cursor = next;
        if (!result.hasMore && events.length < 200) break;
      }
      this.workflowCursor.set(run.runId, cursor);
    }
    return envelopes;
  };
  private async refreshWorkflowEvents(): Promise<void> {
    if (this.workflowRefresh || !this.session) return;
    this.workflowRefresh = (async () => {
      const events = await this.replayWorkflowRuns({ excludeRunIds: new Set() });
      for (const envelope of events) this.emit({ id: `workflow:${envelope.runId}:${envelope.sequence}`, sessionId: this.session!.id, type: "dynamic_workflow_run_progress", timestamp: new Date(), traceId: "z-cli", sequenceNumber: 0, payload: envelope } as SessionEvent);
    })().catch(error => this.notice(`工作流进度读取失败：${String(error)}`)).finally(() => { this.workflowRefresh = undefined; });
    await this.workflowRefresh;
  }
  private async resolvePendingInteractions(): Promise<void> {
    if (!this.session || !this.permissionHandler || this.submitting) return;
    const session = this.session;
    for (const [id, controller] of this.ongoingInteractions) if (!session.snapshot.pendingInteractions.some(i => i.interactionId === id)) {
      controller.abort(); this.ongoingInteractions.delete(id);
    }
    for (const interaction of session.snapshot.pendingInteractions) {
      if (this.ongoingInteractions.has(interaction.interactionId)) continue;
      const controller = new AbortController();
      this.ongoingInteractions.set(interaction.interactionId, controller);
      const signal = AbortSignal.any([controller.signal, this.interactionController.signal]);
      void requestInteraction(interaction, session.id, this.mode, this.permissionHandler, signal)
        .then(answer => session.resolveInteraction(interaction.interactionId, answer))
        .catch(error => { if (!signal.aborted) this.notice(String(error)); })
        .finally(() => this.ongoingInteractions.delete(interaction.interactionId));
    }
  }
  async dispose(): Promise<void> {
    this.shutdown.abort();
    this.interactionController.abort(); this.detachEvents?.(); this.sinks.clear();
    await this.core.dispose();
  }
}
