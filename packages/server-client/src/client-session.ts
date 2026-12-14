import { createHash, randomUUID } from 'node:crypto';
import { TopicWireFrameAssembler, conversationTopicFrameSchema, applyConversationDeltas,
  COMMANDS_REQUIRING_BASE_REVISION, ROW_TARGETING_COMMANDS, v4ConversationRowsRangeResultSchema } from './protocol.mjs';
import type { ClientCore, Workspace } from './core.js';
import type { Snapshot, SessionChange, ConversationRow, PromptInput, SubmitOptions, TurnResult,
  ModelSelection, Mode, InteractionAnswer, ProtocolObject, Attachment } from './types.js';
import { abortError, withTimeout } from './async.js';
import { effectiveMode } from './types.js';

export class ClientSession {
  private state?: Snapshot;
  private rowIndexById = new Map<number, number>();
  private subscription?: string;
  private epoch?: string;
  private sequence = 0;
  private attaching?: Promise<void>;
  private buffering = false;
  private buffer: ProtocolObject[] = [];
  private bufferBytes = 0;
  private assembler = new TopicWireFrameAssembler(conversationTopicFrameSchema);
  private listeners = new Set<(event: SessionChange) => void>();
  private detached = false;
  private cancelPending?: () => Promise<void>;
  private fatal?: Error;
  private configChain: Promise<unknown> = Promise.resolve();
  readonly cwd: string;
  constructor(readonly core: ClientCore, readonly workspace: Workspace, readonly id: string, readonly owned: boolean) {
    this.cwd = workspace.workspacePath;
  }
  get snapshot(): Snapshot { if (!this.state) throw new Error('Session snapshot is not ready'); return this.state; }
  get rows(): ConversationRow[] { return this.state?.rows.window ?? []; }
  get hasPendingOperation(): boolean { return this.cancelPending !== undefined; }
  onChange(listener: (event: SessionChange) => void, replay = true): () => void {
    this.listeners.add(listener);
    if (replay && this.state) listener({ type: 'snapshot', snapshot: this.state, replay: true });
    return () => { this.listeners.delete(listener); };
  }
  private emit(event: SessionChange): void {
    for (const listener of [...this.listeners]) {
      try { listener(event); } catch { /* one view must not corrupt the shared projection */ }
    }
  }
  fail(error: unknown, detached = false): void {
    this.fatal = error instanceof Error ? error : new Error(String(error));
    this.emit({ type: 'error', error: this.fatal, ...(detached ? { detached: true } : {}) });
  }
  connectionLost(): void {
    this.subscription = undefined;
    this.buffer = []; this.bufferBytes = 0;
    this.emit({ type: 'connection', state: 'reconnecting' });
  }
  async ready(): Promise<void> {
    if (this.attaching) await this.attaching;
    if (!this.state) throw new Error('Session snapshot unavailable');
    if (this.fatal) throw this.fatal;
  }
  attach(resume = false): Promise<void> {
    if (this.attaching) return this.attaching;
    this.attaching = this.subscribe(resume).finally(() => { this.attaching = undefined; });
    return this.attaching;
  }
  private async subscribe(resume: boolean): Promise<void> {
    this.detached = false; this.fatal = undefined;
    this.buffering = true; this.buffer = []; this.bufferBytes = 0;
    this.assembler = new TopicWireFrameAssembler(conversationTopicFrameSchema);
    const base = resume && this.state ? { logEpoch: this.state.logEpoch, seq: this.sequence } : undefined;
    try {
      const result = await this.core.rpc('zcode-agent', 'subscribeConversationV4', {
        ...this.workspace, sessionId: this.id, visibility: 'foreground', ...(base ? { base } : {}),
      }, resume);
      const ack = result.ack;
      if (!ack?.subscriptionId || !['snapshot', 'resume'].includes(ack.mode)) throw new Error('Invalid subscription ACK');
      this.subscription = ack.subscriptionId; this.epoch = ack.logEpoch;
      if (ack.mode === 'snapshot') this.sequence = -1;
      this.buffering = false;
      const buffered = this.buffer; this.buffer = []; this.bufferBytes = 0;
      for (const wire of buffered) this.receive(wire);
      await this.waitFor(() => this.state?.logEpoch === ack.logEpoch && this.sequence >= 0, 30000, 'Initial snapshot');
      this.emit({ type: 'connection', state: 'connected' });
    } finally { this.buffering = false; }
  }
  receive(wire: ProtocolObject): void {
    if (this.detached || wire.topic !== `conversation/${this.id}`) return;
    if (this.buffering) {
      this.bufferBytes += Buffer.byteLength(JSON.stringify(wire));
      if (this.bufferBytes > 16 * 1024 * 1024 || this.buffer.length >= 1024) { this.fail(new Error('Subscription staging limit exceeded')); return; }
      this.buffer.push(wire); return;
    }
    if (wire.subscriptionId !== this.subscription) return;
    try {
      for (const event of this.assembler.accept(wire)) {
        if (event.kind === 'fault') { this.resync(`Wire frame: ${event.fault.reasonCode}`); continue; }
        const frame = event.frame;
        if (frame.subscriptionId !== this.subscription || frame.topic !== `conversation/${this.id}`) continue;
        const previous = this.state;
        if (frame.payload.kind === 'snapshot') {
          const snapshot = frame.payload.snapshot as Snapshot;
          if (snapshot.sessionId !== this.id || snapshot.logEpoch !== this.epoch || snapshot.seq !== frame.toSeq) throw new Error('Snapshot identity/watermark mismatch');
          if (this.sequence >= 0 && frame.toSeq < this.sequence) continue;
          this.state = snapshot;
          this.rowIndexById = new Map(snapshot.rows.window.map((row: ConversationRow, index: number) => [row.rowId, index]));
        } else {
          if (frame.toSeq <= this.sequence) continue;
          if (!previous || previous.logEpoch !== this.epoch || frame.fromSeq !== this.sequence) { this.resync('Conversation sequence gap'); return; }
          this.state = { ...applyConversationDeltas(previous, frame.payload.deltas), seq: frame.toSeq };
        }
        this.sequence = frame.toSeq;
        const rowChanges = frame.payload.kind === 'deltas' ? frame.payload.deltas as ProtocolObject[] : [];
        const changedIds = new Set<number>();
        const removed = new Set<number>();
        const appends = new Map<string, { rowId: number; path: string; append: string }>();
        const replaced = new Set<number>();
        for (const delta of rowChanges) {
          if (delta.op === 'row.appended' || delta.op === 'row.upserted') {
            changedIds.add(delta.row.rowId);
            replaced.add(delta.row.rowId);
            if (delta.op === 'row.appended') this.rowIndexById.set(delta.row.rowId, this.rowIndexById.size);
          } else if (delta.op === 'row.delta' && this.rowIndexById.has(delta.rowId)) {
            changedIds.add(delta.rowId);
            if (typeof delta.path === 'string' && typeof delta.append === 'string') {
              const key = `${delta.rowId}:${delta.path}`;
              const old = appends.get(key);
              appends.set(key, { rowId: delta.rowId, path: delta.path, append: (old?.append ?? '') + delta.append });
            }
          } else if (delta.op === 'row.removed' && typeof delta.fromRowId === 'number') {
            for (const rowId of this.rowIndexById.keys()) if (rowId >= delta.fromRowId) {
              removed.add(rowId); changedIds.delete(rowId); this.rowIndexById.delete(rowId);
            }
          }
        }
        // 同帧整行写入可能带有首段或末段文本，只有纯追加才能跳过前缀比较。
        const rowAppends = [...appends.values()].filter(item => !replaced.has(item.rowId) && !removed.has(item.rowId));
        const changedRows = frame.payload.kind === 'snapshot' ? this.state!.rows.window : [...changedIds].sort((a, b) => a - b)
          .flatMap(id => { const index = this.rowIndexById.get(id); return index === undefined ? [] : [this.state!.rows.window[index]!]; });
        if (frame.payload.kind === 'snapshot' && previous) {
          for (const row of previous.rows.window) if (!this.rowIndexById.has(row.rowId)) removed.add(row.rowId);
        }
        this.emit({ type: 'snapshot', snapshot: this.state!, previous, replay: frame.payload.kind === 'snapshot', changedRows,
          removedRowIds: [...removed], rowAppends });
      }
    } catch (error) { this.resync(error instanceof Error ? error.message : String(error)); }
  }
  private resync(reason: string): void {
    if (this.attaching) { this.fail(new Error(reason)); return; }
    void this.attach(false).catch(error => this.fail(error));
  }
  private waitFor<T>(read: () => T | undefined | false, timeoutMs?: number, label = 'Session state', signal?: AbortSignal): Promise<T> {
    if (this.fatal) return Promise.reject(this.fatal);
    if (signal?.aborted) return Promise.reject(signal.reason);
    const existing = read();
    if (existing !== undefined && existing !== false) return Promise.resolve(existing as T);
    let dispose: (() => void) | undefined;
    const promise = new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      const unsubscribe = this.onChange(event => {
        if (event.type === 'error') { reject(event.error); return; }
        try { const value = read(); if (value !== undefined && value !== false) resolve(value as T); }
        catch (error) { reject(error); }
      }, false);
      dispose = () => { unsubscribe(); signal?.removeEventListener('abort', abort); };
    });
    return (timeoutMs ? withTimeout(promise, timeoutMs, label) : promise).finally(() => dispose?.());
  }
  async command(type: string, payload: ProtocolObject = {}): Promise<ProtocolObject> {
    await this.ready();
    if (this.detached) throw new Error('Session is detached');
    const ack = await this.core.sendCommand(this.workspace, this.id, type, payload, {
      ...(COMMANDS_REQUIRING_BASE_REVISION.has(type) ? { baseRevision: this.snapshot.revision } : {}),
      ...(ROW_TARGETING_COMMANDS.has(type) ? { baseLogEpoch: this.snapshot.logEpoch } : {}),
    });
    if (ack.status === 'stale') throw new Error(`${type}: state changed; refresh and retry (${ack.reasonCode ?? 'stale'})`);
    return ack;
  }
  private configuration(type: string, payload: ProtocolObject, confirmed: () => boolean): Promise<void> {
    const run = async () => {
      await this.ready();
      let revision = this.snapshot.revision;
      for (let attempt = 0; attempt < 3; attempt++) {
        const ack = await this.core.sendCommand(this.workspace, this.id, type, payload, { baseRevision: revision });
        if (ack.status === 'stale') { revision = ack.revisionAtDecision; continue; }
        await this.waitFor(confirmed, 15000, `${type} confirmation`);
        return;
      }
      throw new Error(`${type}: concurrent configuration change; retry`);
    };
    const next = this.configChain.then(run, run);
    this.configChain = next.catch(() => {});
    return next;
  }
  setMode(mode: Mode): Promise<void> {
    if (!['guarded', 'plan', 'build', 'edit', 'yolo'].includes(mode)) return Promise.reject(new Error('Invalid collaboration mode'));
    return this.configuration('switchCollaborationMode', { mode }, () => effectiveMode(this.snapshot) === mode);
  }
  async setModel(selection: ModelSelection): Promise<void> {
    const { models } = await this.core.models();
    const model = models.find(m => m.providerId === selection.providerId && m.modelId === selection.modelId);
    if (!model) throw new Error('Model is unavailable from this server');
    const requested = selection.options?.reasoningLevel;
    if (requested && !model.reasoningLevels.includes(requested)) throw new Error(`Unsupported reasoning level: ${requested}`);
    const thought = requested ?? (model.reasoningLevels.includes(this.snapshot.config.thought) ? this.snapshot.config.thought : model.reasoningLevels[0] ?? '');
    await this.configuration('switchModelConfig', { provider: selection.providerId, model: selection.modelId, thought },
      () => this.snapshot.config.provider === selection.providerId && this.snapshot.config.model === selection.modelId && this.snapshot.config.thought === thought);
  }
  async sendInput(input: PromptInput): Promise<ProtocolObject> {
    await this.ready();
    return this.command('sendText', this.inputPayload(input));
  }
  private inputPayload(input: PromptInput): ProtocolObject {
    if (!input.text.trim() && !input.attachments?.length) throw new Error('Prompt is empty');
    return { text: input.text, ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.delivery ? { requestedDelivery: input.delivery } : {}),
      ...(input.heldQueueDisposition ? { heldQueueDisposition: input.heldQueueDisposition, expectedHeldQueueItemIds: input.expectedHeldQueueItemIds ?? [] } : {}),
      modelSelection: this.snapshot.config.modelSelection ?? { providerId: this.snapshot.config.provider, modelId: this.snapshot.config.model,
        ...(this.snapshot.config.thought ? { options: { reasoningLevel: this.snapshot.config.thought } } : {}) },
    };
  }
  async submit(input: PromptInput, options: SubmitOptions = {}): Promise<TurnResult> {
    if (options.signal?.aborted) throw abortError();
    await this.ready();
    if (this.hasPendingOperation) throw new Error('A prompt is already pending for this session');
    if (this.snapshot.control.canStop && !input.delivery) throw new Error('Session is busy; use the queue or guide action');
    if (options.signal?.aborted) throw abortError();
    let interactionError: Error | undefined;
    const interactions = new Map<string, AbortController>();
    const processInteractions = () => {
      const current = this.state?.pendingInteractions ?? [];
      for (const [id, controller] of interactions) if (!current.some(i => i.interactionId === id)) controller.abort();
      if (!options.onInteraction) return;
      for (const interaction of current) {
        if (interactions.has(interaction.interactionId)) continue;
        const controller = new AbortController(); interactions.set(interaction.interactionId, controller);
        const interactionSignal = options.interactionSignal
          ? AbortSignal.any([controller.signal, options.interactionSignal])
          : controller.signal;
        if (interactionSignal.aborted) continue;
        void (async () => {
          try {
            const answer = await options.onInteraction!(interaction, interactionSignal);
            if (!interactionSignal.aborted) await this.resolveInteraction(interaction.interactionId, answer);
          } catch (error) {
            if (interactionSignal.aborted) return;
            interactionError = error instanceof Error ? error : new Error(String(error));
            await this.cancelPending?.().catch(() => {});
          }
        })();
      }
    };
    const unsubscribe = this.onChange(event => { if (event.type === 'snapshot') processInteractions(); }, false);
    try {
      const { row: turn, commandId } = await this.runInput('sendText', this.inputPayload(input), options.signal, processInteractions);
      if (interactionError) throw interactionError;
      if (turn.state === 'failed') throw new Error(this.snapshot.control.lastError?.message ?? 'Server execution failed');
      return { sessionId: this.id, turnId: turn.turnId, commandId, status: turn.state === 'completedInterrupted' ? 'cancelled' : 'completed',
        text: this.rows.filter(r => r.turnId === turn.turnId && r.kind === 'assistantText').map(r => r.text ?? '').join('\n'), snapshot: this.snapshot };
    } finally {
      unsubscribe();
      for (const controller of interactions.values()) controller.abort();
    }
  }
  /** 普通输入与手动压缩都可能排队。直接取消和信号取消共享一次归属确认与服务端请求。 */
  private async runInput(type: 'sendText' | 'compact', payload: ProtocolObject, signal?: AbortSignal, onAdmission?: () => void) {
    if (this.hasPendingOperation) throw new Error('A prompt is already pending for this session');
    if (this.detached) throw new Error('Session is detached');
    if (signal?.aborted) throw abortError();
    const commandId = randomUUID();
    const waiting = new AbortController();
    const admission = this.core.sendCommand(this.workspace, this.id, type, payload, { commandId }).then(ack => {
      if (ack.status === 'stale' || ack.status === 'noop' || (type === 'sendText' && !ack.result))
        throw new Error(`${type} was not admitted: ${ack.reasonCode ?? ack.status}`);
      return ack.result?.inputId ?? commandId;
    });
    let cancellation: Promise<void> | undefined;
    const cancel = () => cancellation ??= admission.then(async inputId => {
      if (waiting.signal.aborted) return;
      const removed = await this.cancelInput(commandId, inputId, waiting.signal);
      if (removed) waiting.abort(abortError());
    }).catch(error => {
      if (waiting.signal.aborted) return;
      waiting.abort(error);
      throw error;
    });
    this.cancelPending = cancel;
    const onAbort = () => { void cancel().catch(() => {}); };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    try {
      const inputId = await admission;
      onAdmission?.();
      const matches = (row: ConversationRow) => row.sourceCommandId === commandId || row.sourceCommandId === inputId;
      const row = await this.waitFor(() => {
        if (type === 'compact') return this.rows.find(r => r.kind === 'timelineMarker' && matches(r) &&
          r.marker?.type === 'compact' && r.marker.origin === 'manual' && r.marker.status !== 'running');
        const user = this.rows.find(r => r.kind === 'userInput' && matches(r));
        return this.rows.find(r => r.kind === 'turnHeader' && (matches(r) || (user && r.turnId === user.turnId)) && r.state !== 'running');
      }, undefined, type, waiting.signal);
      return { row, commandId };
    } finally {
      waiting.abort();
      this.cancelPending = undefined;
      signal?.removeEventListener('abort', onAbort);
    }
  }
  async cancel(): Promise<void> {
    const pending = this.cancelPending;
    if (pending) return pending();
    await this.ready();
    if (this.cancelPending) return this.cancelPending();
    if (!this.snapshot.control.canStop) return;
    const foreground = this.snapshot.control.activeWorks?.find((work: any) => work.foregroundExecutionId);
    await this.command('stop', foreground ? { expectedForegroundExecutionId: foreground.foregroundExecutionId } : {});
  }
  /** 只有队列项成功删除时才直接结束等待。已开始的任务仍以服务端终态为准。 */
  private async cancelInput(commandId: string, inputId: string, signal: AbortSignal): Promise<boolean> {
    const matches = (value: ProtocolObject) => value.sourceCommandId === commandId || value.sourceCommandId === inputId;
    const queued = () => this.snapshot.queue.items.find((item: ProtocolObject) => matches(item) || item.queueItemId === inputId);
    const foreground = () => this.snapshot.control.activeWorks.find((work: ProtocolObject) => matches(work) && work.foregroundExecutionId);
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.waitFor(() => foreground() || queued(), 5000, 'Input ownership confirmation', signal);
      signal.throwIfAborted();
      const work = foreground();
      if (work) {
        await this.command('stop', { expectedForegroundExecutionId: work.foregroundExecutionId });
        return false;
      }
      const item = queued();
      if (!item) continue;
      const ack = await this.core.sendCommand(this.workspace, this.id, 'deleteQueueItem',
        { queueItemId: item.queueItemId }, { baseRevision: this.snapshot.revision });
      if (ack.status === 'accepted' || ack.status === 'duplicate') return true;
      // 排队项可能刚转入执行，等投影追上决策版本，再按归属重新定位。
      await this.waitFor(() => this.snapshot.revision >= ack.revisionAtDecision, 5000, 'Queue revision', signal);
    }
    throw new Error('Cannot confirm queue cancellation after concurrent changes');
  }
  async resolveInteraction(id: string, answer: InteractionAnswer): Promise<void> {
    const interaction = this.snapshot.pendingInteractions.find(i => i.interactionId === id);
    if (!interaction) return;
    if (interaction.kind === 'workspaceHookReview') throw new Error('Workspace hook review requires the server settings review flow');
    await this.command('resolveInteraction', { interactionId: id, answer });
  }
  async compact(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.ready();
    const { row } = await this.runInput('compact', { modelSelection: this.snapshot.config.modelSelection }, signal);
    if (row.marker.status === 'cancelled') throw abortError();
    if (row.marker.status === 'failed') throw new Error('Server compaction failed');
  }
  private async readHistoryPage(epoch: string, beforeRowId: number | undefined, limit: number, watermark?: number) {
    const page = v4ConversationRowsRangeResultSchema.parse(await this.core.rpc('zcode-agent', 'conversationRowsRangeV4', {
      ...this.workspace, sessionId: this.id, limit, ...(beforeRowId !== undefined ? { beforeRowId } : {}),
    }));
    if (page.atLogEpoch !== epoch || this.snapshot.logEpoch !== epoch) throw new Error('History changed epoch; reload this session');
    if (watermark !== undefined && page.atSeq !== watermark) throw new Error('History changed while paging; reload this session');
    const rows = page.rows as ConversationRow[];
    if (rows.length > limit || (!rows.length && page.hasMore) ||
        rows.some((row, i) => (beforeRowId !== undefined && row.rowId >= beforeRowId) || (i > 0 && row.rowId <= rows[i - 1]!.rowId))) {
      throw new Error('Invalid history cursor or ordering');
    }
    return { rows, hasMore: page.hasMore as boolean, atSeq: page.atSeq as number };
  }
  async history(): Promise<ConversationRow[]> {
    return this.historyPage(undefined, Number.MAX_SAFE_INTEGER);
  }
  /** 界面可以请求多页记录。服务端单次最多返回 200 行，遇到末页立即停止。 */
  async historyPage(beforeRowId?: number, limit = 200): Promise<ConversationRow[]> {
    await this.ready();
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid history page size');
    const epoch = this.snapshot.logEpoch;
    const pages: ConversationRow[][] = [];
    let watermark: number | undefined;
    while (limit > 0) {
      const page = await this.readHistoryPage(epoch, beforeRowId, Math.min(limit, 200), watermark);
      pages.push(page.rows);
      if (!page.hasMore) break;
      beforeRowId = page.rows[0]!.rowId;
      watermark = page.atSeq;
      limit -= page.rows.length;
    }
    return pages.length === 1 ? pages[0]! : pages.reverse().flat();
  }
  /** 服务端仅支持向前翻页。先记下游标，保留最早一页，再按时间正序逐页交付。 */
  async *historyPages(pageSize = 200): AsyncGenerator<ConversationRow[]> {
    await this.ready();
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) throw new Error('Invalid history page size');
    const epoch = this.snapshot.logEpoch;
    const cursors: (number | undefined)[] = [];
    let beforeRowId: number | undefined;
    let page = await this.readHistoryPage(epoch, beforeRowId, pageSize);
    const watermark = page.atSeq;
    while (page.hasMore) {
      cursors.push(beforeRowId);
      beforeRowId = page.rows[0]!.rowId;
      page = await this.readHistoryPage(epoch, beforeRowId, pageSize, watermark);
    }
    if (page.rows.length) yield page.rows;
    while (cursors.length) {
      const upper = cursors.pop();
      page = await this.readHistoryPage(epoch, upper, pageSize, watermark);
      if (page.rows[0]?.rowId !== beforeRowId) throw new Error('History cursor changed while replaying');
      beforeRowId = upper;
      yield page.rows;
    }
  }
  query(method: string, params: ProtocolObject = {}): Promise<any> {
    return this.core.query(this.workspace, method, { ...params, sessionId: this.id });
  }
  async fork(rowId?: number): Promise<ClientSession> {
    const rows = await this.history();
    const row = rowId !== undefined ? rows.find(r => r.rowId === rowId) : rows.findLast(r => r.actions?.canFork);
    if (!row?.actions?.canFork || !row.entityId) throw new Error('No forkable response at this position');
    const ack = await this.command('forkAssistant', { target: { rowId: row.rowId, entityId: row.entityId } });
    if (!ack.result?.sessionId) throw new Error('Fork ACK did not return a session identity');
    return this.core.loadSession(this.cwd, ack.result.sessionId);
  }
  async upload(input: { data: Uint8Array; mime: string; fileName: string }, signal?: AbortSignal): Promise<Attachment> {
    signal?.throwIfAborted();
    if (input.data.byteLength > 32 * 1024 * 1024) throw new Error('Attachment exceeds client limit (32 MiB)');
    const data = Buffer.from(input.data), size = 384 * 1024;
    const common = { ...this.workspace, sessionId: this.id, uploadId: randomUUID() };
    try {
      const begin = await this.core.rpc('zcode-agent', 'attachmentBeginV4', { ...common, fileName: input.fileName, mime: input.mime,
        totalBytes: data.length, totalChunks: Math.ceil(data.length / size), checksum: `sha256:${createHash('sha256').update(data).digest('hex')}` });
      let ref = begin.ref;
      if (begin.state !== 'committed') {
        for (let index = begin.nextChunkIndex; index < Math.ceil(data.length / size); index++) {
          signal?.throwIfAborted();
          const chunk = await this.core.rpc('zcode-agent', 'attachmentChunkV4', { ...common, chunkIndex: index, dataBase64: data.subarray(index * size, (index + 1) * size).toString('base64') });
          if (chunk.nextChunkIndex !== index + 1) throw new Error('Attachment upload cursor mismatch');
        }
        signal?.throwIfAborted();
        ref = (await this.core.rpc('zcode-agent', 'attachmentCommitV4', common)).ref;
      }
      if (!ref) throw new Error('Attachment upload has no committed reference');
      return { ref, mime: input.mime, fileName: input.fileName, bytes: data.length };
    } catch (error) { await this.core.rpc('zcode-agent', 'attachmentAbortV4', common).catch(() => {}); throw error; }
  }
  async close(options: { cancelRunning?: boolean } = {}): Promise<void> {
    if (!options.cancelRunning && (this.snapshot.control.canStop || this.snapshot.backgroundWorks.some(w => ['running', 'pending'].includes(w.status))))
      throw new Error('Session has running work; pass cancelRunning to confirm closing it');
    await this.core.rpc('zcode-session', 'closeSession', { ...this.workspace, sessionId: this.id });
    await this.detach();
  }
  async delete(): Promise<void> {
    if (this.snapshot.control.canStop) throw new Error('Session is running; cancel it before deleting');
    await this.command('deleteSession', {});
    await this.detach();
  }
  async detach(): Promise<void> {
    if (this.detached) return;
    this.detached = true;
    this.core.forget(this);
    if (this.subscription) await this.core.rpc('zcode-agent', 'unsubscribeConversationV4', { ...this.workspace, subscriptionId: this.subscription }).catch(() => {});
    this.subscription = undefined;
    this.fail(new Error('Session detached; any pending execution may continue on server'), true);
    this.listeners.clear();
  }
}
