import { EventEmitter } from 'node:events';
export const catalog = [
  { providerId: 'test/provider', providerName: 'Test', modelId: 'model/a', name: 'A', reasoningLevels: ['low', 'high'] },
  { providerId: 'test/provider', providerName: 'Test', modelId: 'model/b', name: 'B', reasoningLevels: ['medium'] },
];
export function row(rowId, kind, fields = {}) { return { rowId, kind, turnId: 'turn-1', entityId: `row-${rowId}`, createdAt: 1, createdAtSeq: rowId, ...fields }; }
export class FakeSession {
  listeners = new Set(); rows = []; submissions = []; uploads = []; answers = []; commands = []; closed = false; deleted = false; detached = false;
  constructor(core, id, cwd) {
    this.core = core; this.id = id; this.cwd = cwd;
    this.snapshot = { sessionId: id, logEpoch: 'epoch', seq: 1, revision: 1, config: { provider: catalog[0].providerId, model: catalog[0].modelId, thought: 'high', thoughtLevels: ['low', 'high'], mode: 'guarded', modelSelection: { providerId: catalog[0].providerId, modelId: catalog[0].modelId, options: { reasoningLevel: 'high' } } }, rows: { window: this.rows }, control: { canStop: false }, pendingInteractions: [], backgroundWorks: [], queue: { items: [] }, plan: null, usage: { contextWindow: null }, meta: { title: 'Fixture' } };
  }
  onChange(listener, replay = true) { this.listeners.add(listener); if (replay) listener({ type: 'snapshot', snapshot: this.snapshot, replay: true }); return () => this.listeners.delete(listener); }
  emit() { this.snapshot.rows.window = this.rows; this.snapshot.revision++; for (const listener of this.listeners) listener({ type: 'snapshot', snapshot: this.snapshot, replay: false }); }
  async setMode(mode) { this.snapshot.config.planEnabled = mode === 'plan'; if (mode !== 'plan') this.snapshot.config.mode = mode; this.emit(); }
  async setModel(selection) { const model = catalog.find(m => m.modelId === selection.modelId); const thought = selection.options?.reasoningLevel ?? model.reasoningLevels[0]; this.snapshot.config = { ...this.snapshot.config, provider: selection.providerId, model: selection.modelId, thought, thoughtLevels: model.reasoningLevels, modelSelection: { ...selection, options: { reasoningLevel: thought } } }; this.emit(); }
  async compact(signal) { signal?.throwIfAborted(); this.commands.push({type: 'compact', payload: {}}); }
  async command(type, payload) { this.commands.push({ type, payload }); return { status: 'accepted' }; }
  async submit(input, options = {}) {
    this.submissions.push(input); this.snapshot.control.canStop = true;
    try {
      if (this.core.behavior) return await this.core.behavior(this, input, options);
      this.rows = [row(0, 'turnHeader', { state: 'running' }), row(1, 'userInput', { text: input.text }), row(2, 'reasoning', { text: 'thinking' }), row(3, 'toolCall', { toolCallId: 'tool-1', toolName: 'Read', status: 'running', inputText: '{"path":"file.txt"}', input: { path: 'file.txt' } }), row(4, 'assistantText', { text: `${this.id}: first`, state: 'streaming' })];
      this.emit();
      this.rows[3] = { ...this.rows[3], status: 'success', output: { text: 'file contents' } };
      this.rows[4] = { ...this.rows[4], text: `${this.id}: first + last`, state: 'complete' };
      this.rows[0] = { ...this.rows[0], state: 'completedSuccess' };
      this.snapshot.usage.contextWindow = { usedTokens: 20, maxTokens: 1000 };
      this.snapshot.plan = { items: [{ content: 'Read file', status: 'completed' }] };
      this.emit();
      return this.result('completed');
    } finally { this.snapshot.control.canStop = false; this.emit(); }
  }
  result(status) { return { sessionId: this.id, turnId: 'turn-1', commandId: 'cmd', status, text: '', snapshot: this.snapshot }; }
  async resolveInteraction(id, answer) { this.answers.push({ id, answer }); this.snapshot.pendingInteractions = []; this.emit(); }
  async cancel() { this.cancelled = true; this.snapshot.control.canStop = false; this.emit(); }
  async upload(input, signal) { signal?.throwIfAborted(); this.uploads.push(input); return { ref: 'zcode-attachment://fixture/1', fileName: input.fileName, mime: input.mime, bytes: input.data.length }; }
  async history() { return this.rows; }
  async close() { this.closed = true; await this.detach(); }
  async delete() { this.deleted = true; this.core.sessions.delete(this.id); await this.detach(); }
  async detach() { this.detached = true; this.listeners.clear(); }
  async fork() { const child = await this.core.createSession(this.cwd, {}); child.rows = structuredClone(this.rows); child.emit(); return child; }
}
export class FakeCore {
  sessions = new Map(); creates = []; loads = []; count = 0; disposed = false;
  async connect() { this.connected = true; }
  async models() { return { models: catalog, effectiveSelection: { providerId: catalog[0].providerId, modelId: catalog[0].modelId } }; }
  async createSession(cwd, options) { this.creates.push({ cwd, options }); const session = new FakeSession(this, `fixture-${++this.count}`, cwd); this.sessions.set(session.id, session); return session; }
  async loadSession(cwd, id, options) { this.loads.push({ cwd, id, options }); const session = this.sessions.get(id); if (!session || session.cwd !== cwd) throw new Error('Unknown fixture session'); session.detached = false; return session; }
  async listSessions(cwd) { return [...this.sessions.values()].filter(s => !cwd || s.cwd === cwd).map(s => ({ sessionId: s.id, cwd: s.cwd, title: 'Fixture', updatedAt: 1 })); }
  async dispose() { this.disposed = true; }
}
