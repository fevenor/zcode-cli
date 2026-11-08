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
  private busy = false;
  private currentCommand?: string;
  private fatal?: Error;
  private configChain: Promise<unknown> = Promise.resolve();
  readonly cwd: string;
  constructor(readonly core: ClientCore, readonly workspace: Workspace, readonly id: string, readonly owned: boolean) {
    this.cwd = workspace.workspacePath;
  }
  get snapshot(): Snapshot { if (!this.state) throw new Error('Session snapshot is not ready'); return this.state; }
  get rows(): ConversationRow[] { return this.state?.rows.window ?? []; }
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
  fail(error: unknown): void {
    this.fatal = error instanceof Error ? error : new Error(String(error));
    this.emit({ type: 'error', error: this.fatal });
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
        } else {
          if (frame.toSeq <= this.sequence) continue;
          if (!previous || previous.logEpoch !== this.epoch || frame.fromSeq !== this.sequence) { this.resync('Conversation sequence gap'); return; }
          this.state = { ...applyConversationDeltas(previous, frame.payload.deltas), seq: frame.toSeq };
        }
        this.sequence = frame.toSeq;
        this.emit({ type: 'snapshot', snapshot: this.state!, previous, replay: frame.payload.kind === 'snapshot' });
      }
    } catch (error) { this.resync(error instanceof Error ? error.message : String(error)); }
  }
  private resync(reason: string): void {
    if (this.attaching) { this.fail(new Error(reason)); return; }
    void this.attach(false).catch(error => this.fail(error));
  }
  private waitFor<T>(read: () => T | undefined | false, timeoutMs?: number, label = 'Session state'): Promise<T> {
    if (this.fatal) return Promise.reject(this.fatal);
    const existing = read();
    if (existing !== undefined && existing !== false) return Promise.resolve(existing as T);
    let dispose: (() => void) | undefined;
    const promise = new Promise<T>((resolve, reject) => {
      dispose = this.onChange(event => {
        if (event.type === 'error') { reject(event.error); return; }
        try { const value = read(); if (value !== undefined && value !== false) resolve(value as T); }
        catch (error) { reject(error); }
      }, false);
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
    if (this.busy) throw new Error('A prompt is already pending for this session');
    if (this.snapshot.control.canStop && !input.delivery) throw new Error('Session is busy; use the queue or guide action');
    if (options.signal?.aborted) throw abortError();
    this.busy = true;
    const commandId = randomUUID(); this.currentCommand = commandId;
    let acknowledged = false, cancelled = false, finished = false, cancellationRequested = false;
    let interactionError: Error | undefined;
    const interactions = new Map<string, AbortController>();
    const pending = new Set<Promise<void>>();
    const processInteractions = () => {
      const current = this.state?.pendingInteractions ?? [];
      for (const [id, controller] of interactions) if (!current.some(i => i.interactionId === id)) controller.abort();
      if (!options.onInteraction) return;
      for (const interaction of current) {
        if (interactions.has(interaction.interactionId)) continue;
        const controller = new AbortController(); interactions.set(interaction.interactionId, controller);
        const task = (async () => {
          try {
            const answer = await options.onInteraction!(interaction, controller.signal);
            if (!controller.signal.aborted) await this.resolveInteraction(interaction.interactionId, answer);
          } catch (error) {
            if (controller.signal.aborted) return;
            interactionError = error instanceof Error ? error : new Error(String(error));
            await this.cancel().catch(() => {});
          }
        })();
        pending.add(task); void task.finally(() => pending.delete(task));
      }
    };
    const requestCancellation = () => {
      if (acknowledged && !finished && !cancellationRequested && this.snapshot.control.canStop) {
        cancellationRequested = true;
        void this.cancel().catch(error => this.fail(error));
      }
    };
    const unsubscribe = this.onChange(event => { if (event.type === 'snapshot') { processInteractions(); if (cancelled) requestCancellation(); } }, false);
    const cancel = () => { cancelled = true; requestCancellation(); };
    options.signal?.addEventListener('abort', cancel, { once: true });
    try {
      // Listener and correlation ID exist before the request can produce its first frame.
      const ack = await this.core.sendCommand(this.workspace, this.id, 'sendText', this.inputPayload(input), { commandId });
      if (ack.status === 'stale' || ack.status === 'noop' || !ack.result) throw new Error(`Prompt was not admitted: ${ack.reasonCode ?? ack.status}`);
      acknowledged = true;
      processInteractions();
      if (cancelled) requestCancellation();
      const inputId = ack.result.inputId ?? commandId;
      const terminal = await this.waitFor(() => {
        const user = this.rows.find(r => r.kind === 'userInput' && (r.sourceCommandId === commandId || r.sourceCommandId === inputId));
        const turn = this.rows.find(r => r.kind === 'turnHeader' && (r.sourceCommandId === commandId || r.sourceCommandId === inputId || (user && r.turnId === user.turnId)));
        return turn && turn.state !== 'running' ? turn : undefined;
      });
      finished = true;
      if (interactionError) throw interactionError;
      if (terminal.state === 'failed') throw new Error(this.snapshot.control.lastError?.message ?? 'Server execution failed');
      return { sessionId: this.id, turnId: terminal.turnId, commandId, status: terminal.state === 'completedInterrupted' ? 'cancelled' : 'completed',
        text: this.rows.filter(r => r.turnId === terminal.turnId && r.kind === 'assistantText').map(r => r.text ?? '').join('\n'), snapshot: this.snapshot };
    } finally {
      finished = true; unsubscribe(); options.signal?.removeEventListener('abort', cancel);
      for (const controller of interactions.values()) controller.abort();
      this.busy = false; this.currentCommand = undefined;
    }
  }
  async cancel(): Promise<void> {
    await this.ready();
    if (this.currentCommand) {
      const queued = this.snapshot.queue.items?.find((q: any) => q.sourceCommandId === this.currentCommand || q.inputId === this.currentCommand);
      if (queued) { await this.command('deleteQueueItem', { queueItemId: queued.queueItemId ?? queued.inputId }); return; }
      const own = this.rows.find(r => r.kind === 'turnHeader' && r.sourceCommandId === this.currentCommand);
      if (own && own.state !== 'running') return;
      // A queued command must never stop somebody else's foreground turn.
      if (!own && this.snapshot.queue.items?.length) throw new Error('Input has not started; cannot cancel another foreground turn');
    }
    if (!this.snapshot.control.canStop) return;
    const foreground = this.snapshot.control.activeWorks?.find((work: any) => work.foregroundExecutionId);
    await this.command('stop', foreground ? { expectedForegroundExecutionId: foreground.foregroundExecutionId } : {});
  }
  async resolveInteraction(id: string, answer: InteractionAnswer): Promise<void> {
    const interaction = this.snapshot.pendingInteractions.find(i => i.interactionId === id);
    if (!interaction) return;
    if (interaction.kind === 'workspaceHookReview') throw new Error('Workspace hook review requires the server settings review flow');
    await this.command('resolveInteraction', { interactionId: id, answer });
  }
  async compact(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const known = new Set(this.rows.map(row => row.rowId));
    const ack = await this.command('compact', { modelSelection: this.snapshot.config.modelSelection });
    if (ack.status === 'noop') throw new Error(`Compaction was not started: ${ack.reasonCode}`);
    const cancel = () => { void this.cancel().catch(error => this.fail(error)); };
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      const marker = await this.waitFor(() => this.rows.find(row => row.kind === 'timelineMarker' &&
        row.marker?.type === 'compact' && !known.has(row.rowId) && row.marker.status !== 'running'));
      if (marker.marker.status === 'cancelled') throw abortError();
      if (marker.marker.status === 'failed') throw new Error('Server compaction failed');
    } finally { signal?.removeEventListener('abort', cancel); }
  }
  async history(): Promise<ConversationRow[]> {
    await this.ready();
    const epoch = this.snapshot.logEpoch;
    const rows = new Map<number, ConversationRow>();
    let beforeRowId: number | undefined;
    for (;;) {
      const page = v4ConversationRowsRangeResultSchema.parse(await this.core.rpc('zcode-agent', 'conversationRowsRangeV4', {
        ...this.workspace, sessionId: this.id, limit: 200, ...(beforeRowId !== undefined ? { beforeRowId } : {}),
      }));
      if (page.atLogEpoch !== epoch) throw new Error('History changed epoch; reload this session');
      for (const row of page.rows) rows.set(row.rowId, row);
      if (!page.hasMore) break;
      const next = page.rows[0]?.rowId;
      if (typeof next !== 'number' || (beforeRowId !== undefined && next >= beforeRowId)) throw new Error('Invalid history cursor');
      beforeRowId = next;
    }
    return [...rows.values()].sort((a, b) => a.rowId - b.rowId);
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
  async close(): Promise<void> {
    if (this.snapshot.control.canStop || this.snapshot.backgroundWorks.some(w => w.status === 'running')) throw new Error('Session is running; cancel it before closing');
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
    this.fail(new Error('Session detached; any pending execution may continue on server'));
    this.listeners.clear();
  }
}
