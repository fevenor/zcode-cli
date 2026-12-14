import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TuiHost } from '../dist/host.js';
import { ClientSession } from '@zcode-cli/server-client';
import { SLASH_COMMANDS, parseSlash } from '../dist/commands.js';
import { FrameToEventMapper, restoreRows } from '../dist/events-map.js';
import { requestInteraction } from '../dist/interactions.js';

const snapshot = id => ({ sessionId: id, logEpoch: 'epoch', seq: 1, revision: 1,
  config: { mode: 'guarded', planEnabled: false, provider: 'provider', model: 'model/with/slashes', thought: 'high', modelSelection: { providerId: 'provider', modelId: 'model/with/slashes', options: { reasoningLevel: 'high' } } },
  rows: { window: [] }, control: { canStop: false }, pendingInteractions: [], backgroundWorks: [], queue: { items: [], autoDrain: true },
  usage: { contextWindow: { usedTokens: 50, maxTokens: 1000 }, cumulative: { inputTokens: 50, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 } } });
const row = (rowId, kind, extras = {}) => ({ rowId, kind, turnId: 'turn-1', entityId: `entity-${rowId}`, createdAt: 1, createdAtSeq: rowId, ...extras });
class FakeSession {
  listeners = new Set(); calls = []; uploads = []; owned = true;
  constructor(id = 'session-1') { this.id = id; this.cwd = '/tmp'; this.snapshot = snapshot(id); }
  get rows() { return this.snapshot.rows.window; }
  onChange(listener, replay = true) { this.listeners.add(listener); if (replay) listener({ type: 'snapshot', snapshot: this.snapshot, replay: true }); return () => this.listeners.delete(listener); }
  update(patch) { const previous = this.snapshot; this.snapshot = { ...previous, seq: previous.seq + 1, ...patch }; for (const listener of this.listeners) listener({ type: 'snapshot', snapshot: this.snapshot, previous, replay: false }); }
  async history() { return this.rows; }
  async historyPage(beforeRowId, limit = 200) { const rows = [...this.rows].sort((a, b) => a.rowId - b.rowId).filter(row => beforeRowId === undefined || row.rowId < beforeRowId); this.calls.push(['historyPage', beforeRowId, limit]); return rows.slice(-limit); }
  async detach() { this.calls.push(['detach']); }
  async close() { this.calls.push(['close']); }
  async setMode(mode) { this.calls.push(['mode', mode]); this.update({ config: { ...this.snapshot.config, mode: mode === 'plan' ? 'guarded' : mode, planEnabled: mode === 'plan' } }); }
  async setModel(modelSelection) { this.calls.push(['model', modelSelection]); this.update({ config: { ...this.snapshot.config, provider: modelSelection.providerId, model: modelSelection.modelId, thought: modelSelection.options?.reasoningLevel ?? '', modelSelection } }); }
  async upload(input) { this.uploads.push(input); return { ref: 'artifact:1', fileName: input.fileName, mime: input.mime, bytes: input.data.length }; }
  async submit(input, options) {
    this.calls.push(['submit', input]);
    this.update({ rows: { window: [row(1, 'turnHeader', { state: 'running', startedAt: 1 }), row(2, 'userInput', { text: input.text, origin: 'realUser' })] }, control: { canStop: true } });
    this.update({ rows: { window: [...this.rows, row(3, 'reasoning', { text: 'thought', state: 'complete' }), row(4, 'assistantText', { text: 'answer', state: 'complete' })] } });
    this.update({ rows: { window: this.rows.map(r => r.kind === 'turnHeader' ? { ...r, state: 'completedSuccess', endedAt: 20 } : r) }, control: { canStop: false } });
    return { sessionId: this.id, turnId: 'turn-1', text: 'answer', status: 'completed', snapshot: this.snapshot };
  }
  async sendInput(input) { this.calls.push(['sendInput', input]); this.update({ queue: { ...this.snapshot.queue, items: [...this.snapshot.queue.items, { sourceCommandId: 'command-q', queueItemId: 'queue-q', text: input.text }] } }); return { status: 'accepted', commandId: 'command-q', result: { inputId: 'queue-q', delivery: input.delivery } }; }
  async command(name, payload) {
    this.calls.push(['command', name, payload]);
    if (name === 'compact') this.update({ rows: { window: [...this.rows, row(99, 'timelineMarker', { sourceCommandId: 'compact-1', marker: { type: 'compact', status: 'success', origin: 'manual' } })] } });
    return { status: 'accepted', commandId: name === 'compact' ? 'compact-1' : 'cmd' };
  }
  async compact(signal) { this.calls.push(['compact', signal]); await this.command('compact', {}); }
  async query(name, params) {
    this.calls.push(['query', name, params]);
    if (name === 'conversationWorkflowRunsV4') return { runs: [{ runId: 'run-1', status: 'completed' }] };
    if (name === 'conversationWorkflowRunEventsV4') return { events: params.afterSequence ? [] : [{ sequence: 1, type: 'run-started', payload: { name: 'test' } }], hasMore: false };
    if (name === 'listSessionSubagents') return { revision: 0, childSessionIds: [], running: [], ended: { total: 0, items: [] } };
    return { available: true };
  }
  async resolveInteraction(id, answer) { this.calls.push(['resolve', id, answer]); }
  async cancel() { this.calls.push(['cancel']); this.update({ control: { canStop: false } }); }
  async fork(id) { this.calls.push(['fork', id]); return new FakeSession('forked'); }
}
class FakeCore {
  session = new FakeSession(); calls = []; listing = [{ sessionId: 'session-1', title: 'One' }, { sessionId: 'session-2', title: 'Two' }];
  async connect() { this.calls.push(['connect']); }
  async models() { return { models: [{ providerId: 'provider', providerName: 'Provider', modelId: 'model/with/slashes', name: 'Model', reasoningLevels: ['low', 'high'], config: { properties: { contextWindow: 1000 } } }], effectiveSelection: this.session.snapshot.config.modelSelection }; }
  async createSession(cwd, options) { this.calls.push(['create', cwd, options]); return this.session; }
  async loadSession(cwd, id) { this.calls.push(['load', cwd, id]); return this.session; }
  async listSessions() { this.calls.push(['list']); return this.listing; }
  async workspaceQuery(cwd, name, params) { this.calls.push(['query', name, params]); return { available: true }; }
  async auth(method, args = []) {
    this.calls.push(['auth', method, args]);
    if (method === 'getProviders') return [{ id: 'provider', displayName: 'Provider', enabled: true }];
    if (method === 'getActiveProvider') return 'provider';
    if (method === 'startOAuthWithPolling') return { provider: 'provider', authorizeUrl: 'https://example.test/authorize' };
    return null;
  }
  async dispose() {}
}
function harness(cwd = '/tmp') { const core = new FakeCore(); let exited = false; const host = new TuiHost(cwd, { core, onExit: () => { exited = true; } }); return { host, core, session: core.session, exited: () => exited }; }
const opts = () => ({ abortSignal: new AbortController().signal });

test('one exact registry contains all 20 official commands and 6 aliases', () => {
  for (const name of ['help', 'login', 'logout', 'compact', 'init', 'expert', 'effort', 'dwf', 'fork', 'locale', 'mcp', 'plugins', 'mode', 'model', 'new', 'resume', 'rewind', 'skill', 'goal', 'workflow']) assert.ok(SLASH_COMMANDS.some(c => c.name === name));
  for (const [alias, name] of [['variant','effort'], ['language','locale'], ['plugin','plugins'], ['clear','new'], ['continue','resume'], ['target','goal']]) assert.equal(parseSlash(`/${alias}`).name, name);
  assert.equal(parseSlash('/model provider/model').name, 'model');
  assert.equal(parseSlash('/MODEL provider/model').name, 'model');
  assert.equal(parseSlash('/modelz').known, false);
});
test('unknown and unsupported commands never create sessions or become model prompts', async () => {
  const { host, core, session } = harness();
  for (const command of ['/unknown', '/login invalid-provider', '/expert']) await assert.rejects(host.submitPrompt(command, opts()));
  assert.equal(core.calls.some(c => c[0] === 'create'), false);
  assert.equal(session.calls.some(c => c[0] === 'submit'), false);
});
test('model commands do not reach mode and support slash-containing model IDs before creation', async () => {
  const { host, core, session } = harness();
  await host.submitPrompt('/model provider/model/with/slashes', opts());
  await host.submitPrompt('/effort low', opts());
  const startup = await host.loadStartupOptions();
  assert.equal(startup.initialThoughtLevel, 'low');
  assert.equal(startup.modelOptions[0].contextWindow, 1000);
  await host.submitPrompt('hello', opts());
  assert.equal(core.calls.find(c => c[0] === 'create')[2].model.options.reasoningLevel, 'low');
  assert.equal(session.calls.some(c => c[0] === 'mode'), false);
});
test('mode validation rejects prefixes; effective plan is independent of permission policy', async () => {
  const { host, session } = harness();
  await host.submitPrompt('/new', opts());
  await assert.rejects(host.submitPrompt('/mode l', opts()), /无效模式/);
  const result = await host.submitPrompt('/mode plan', opts());
  assert.equal(session.snapshot.config.mode, 'guarded');
  assert.equal(result.mode, 'plan');
  assert.equal((await host.loadStartupOptions()).initialMode, 'plan');
});
test('resume selection carries stable IDs and ambiguous prefixes are rejected', async () => {
  const { host, core } = harness();
  const picker = await host.submitPrompt('/resume', opts());
  assert.equal(picker.selection.items[0].command, '/resume session-1');
  core.listing.reverse();
  await host.submitPrompt(picker.selection.items[0].command, opts());
  assert.equal(core.calls.find(c => c[0] === 'load')[2], 'session-1');
  await assert.rejects(host.submitPrompt('/resume session-', opts()), /不唯一/);
  await assert.rejects(host.submitPrompt('/resume 1', opts()), /找不到/);
});
test('TUI 恢复和翻页使用真实客户端分页，每次最多请求 200 行', async () => {
  const { host, core } = harness();
  const rows = Array.from({ length: 650 }, (_, index) => row(index + 1, 'userInput', { text: `prompt-${index + 1}`, origin: 'realUser' }));
  const requests = [];
  core.rpc = async (_channel, method, { beforeRowId, limit }) => {
    assert.equal(method, 'conversationRowsRangeV4');
    assert.ok(limit <= 200);
    requests.push([beforeRowId, limit]);
    const available = rows.filter(row => beforeRowId === undefined || row.rowId < beforeRowId);
    return { rows: available.slice(-limit), hasMore: available.length > limit, atLogEpoch: 'epoch', atSeq: 1, atRevision: 1 };
  };
  const session = new ClientSession(core, { workspacePath: '/tmp' }, 'session-1', false);
  session.state = { ...snapshot(session.id), rows: { window: rows.slice(-100), totalCount: rows.length } };
  core.loadSession = async () => session;
  const resumed = await host.submitPrompt('/resume session-1', opts());
  assert.equal(resumed.restoredMessages.length, 400);
  assert.deepEqual(requests, [[undefined, 200], [451, 200]]);
  const older = await host.submitPrompt('/older', opts());
  assert.equal(older.restoredMessages.length, 600);
  assert.equal(older.resetSessionProjection, true);
  assert.equal(older.restoredMessages[0].content, 'prompt-51');
  assert.equal((await host.submitPrompt('/older', opts())).restoredMessages.length, 650);
  assert.match((await host.submitPrompt('/older', opts())).response, /开头/);
  assert.deepEqual(requests.slice(2), [[251, 200], [51, 200], [1, 200]]);
});
test('已订阅完整历史时只恢复最近 400 行，不重复读取', async () => {
  const { host, session } = harness();
  session.snapshot.rows.window = Array.from({ length: 650 }, (_, index) => row(index + 1, 'userInput', { text: String(index + 1), origin: 'realUser' }));
  const resumed = await host.submitPrompt('/resume session-1', opts());
  assert.equal(resumed.restoredMessages.length, 400);
  assert.equal(session.calls.some(call => call[0] === 'historyPage'), false);
  assert.equal((await host.submitPrompt('/older', opts())).restoredMessages.length, 600);
});
test('/clear uses official new-session semantics and /quit requests renderer exit', async () => {
  const { host, core, exited } = harness();
  const result = await host.submitPrompt('/clear', opts());
  assert.equal(result.resetSessionProjection, true);
  assert.equal(core.calls.find(c => c[0] === 'create')[2].mode, 'guarded');
  await host.submitPrompt('/quit', opts()); assert.equal(exited(), true);
});
test('all text is delivered exactly once and result does not append a duplicate response', async () => {
  const { host } = harness(); const events = [];
  host.subscribeSessionEvents(e => events.push(e));
  const result = await host.submitPrompt('hello', opts());
  assert.equal(result.response, '');
  assert.equal(events.filter(e => e.type === 'model_streaming' && e.payload.kind === 'text_delta').map(e => e.payload.delta).join(''), 'answer');
  assert.equal(events.filter(e => e.type === 'turn_complete').length, 1);
  assert.equal(events.find(e => e.type === 'turn_complete').payload.response, '');
  assert.equal((await host.recallPreviousInput()).text, 'hello');
});
test('busy input uses queue identity; guide is explicit and session replacement is blocked', async () => {
  const { host, session } = harness(); await host.submitPrompt('/new', opts());
  session.update({ control: { canStop: true } });
  const queued = await host.sendInput('next', {});
  assert.equal(queued.kind, 'queued'); assert.equal(queued.pendingInputId, 'queue-q');
  assert.equal(session.calls.find(c => c[0] === 'sendInput')[1].delivery, 'queue');
  await host.submitPrompt('/guide focus here', opts());
  assert.equal(session.calls.filter(c => c[0] === 'sendInput').at(-1)[1].delivery, 'guide');
  await assert.rejects(host.submitPrompt('/new', opts()), /仍在执行/);
});
test('compact resolves from terminal marker, exposes no placeholder response and rejects custom unsupported instructions', async () => {
  const { host } = harness(); await host.submitPrompt('/new', opts()); const events = []; host.subscribeSessionEvents(e => events.push(e));
  const result = await host.submitPrompt('/compact', opts());
  assert.equal(result.response, ''); assert.ok(events.some(e => e.type === 'compact_completed'));
  await assert.rejects(host.submitPrompt('/compact keep files', opts()), /不接受/);
});
test('attachments upload bytes and committed references are included in prompt', async () => {
  const { host, session } = harness();
  await host.submitPrompt({ text: 'image', attachments: [{ type: 'image', content: 'data:image/png;base64,aGVsbG8=' }] }, opts());
  assert.equal(session.uploads[0].data.toString(), 'hello');
  assert.equal(session.calls.find(c => c[0] === 'submit')[1].attachments[0].ref, 'artifact:1');
});
test('/init expands the intentional model command and respects hidden instructions', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'zcli-tui-'));
  try {
    const { host, session } = harness(cwd); await writeFile(path.join(cwd, 'AGENTS.md'), 'existing instructions');
    await host.submitPrompt('/init use pnpm', opts());
    assert.match(session.calls.find(c => c[0] === 'submit')[1].text, /read and edit it carefully/);
    assert.match(session.calls.find(c => c[0] === 'submit')[1].text, /use pnpm/);
    assert.equal(await readFile(path.join(cwd, 'AGENTS.md'), 'utf8'), 'existing instructions');
    await mkdir(path.join(cwd, '.zcode')); await writeFile(path.join(cwd, '.zcode/AGENTS.md'), 'hidden');
    const count = session.calls.filter(c => c[0] === 'submit').length;
    assert.match((await host.submitPrompt('/init', opts())).response, /已有说明文件/);
    assert.equal(session.calls.filter(c => c[0] === 'submit').length, count);
  }
  finally { await rm(cwd, { recursive: true, force: true }); }
});
test('@ file suggestions respect cancellation and skip generated/private directories', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'zcli-paths-'));
  try { await mkdir(path.join(cwd, 'src')); await writeFile(path.join(cwd, 'src/a.ts'), ''); await mkdir(path.join(cwd, '.git')); await writeFile(path.join(cwd, '.git/private'), '');
    const { host } = harness(cwd); const result = await host.listWorkspacePathSuggestions({ token: 'a.ts' }); assert.deepEqual(result.items, [{ kind: 'file', path: 'src/a.ts' }]);
    const controller = new AbortController(); controller.abort(); await assert.rejects(host.listWorkspacePathSuggestions({ token: '', abortSignal: controller.signal }));
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
test('workflow journal queries become vendor progress envelopes', async () => {
  const { host } = harness(); await host.submitPrompt('/new', opts());
  const events = await host.replayWorkflowRuns({ excludeRunIds: new Set() });
  assert.deepEqual(events[0], { runId: 'run-1', toolCallId: undefined, sequence: 1, eventType: 'run-started', payload: { name: 'test' } });
});
test('resumed permission request works without submitting a new prompt', async () => {
  const { host, session } = harness();
  session.snapshot.pendingInteractions = [{ interactionId: 'permission-1', kind: 'permission', payload: { toolName: 'Bash', detail: { command: 'pwd' }, options: [{ kind: 'allowOnce', optionId: 'allow-1' }, { kind: 'deny', optionId: 'deny-1' }] } }];
  session.snapshot.control.canStop = true;
  await host.loadStartupOptions('session-1');
  host.registerPermissionHandler(async () => ({ decision: 'allow' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(session.calls.find(c => c[0] === 'resolve'), ['resolve', 'permission-1', { optionId: 'allow-1' }]);
});
test('permission persistence uses server allowAlways ID and user-once suppresses project choice', async () => {
  const interaction = { interactionId: 'p', kind: 'permission', payload: { toolName: 'Bash', detail: {}, options: [{ kind: 'allowOnce', optionId: 'once' }, { kind: 'allowAlways', optionId: 'project' }, { kind: 'deny', optionId: 'deny' }] } };
  const answer = await requestInteraction(interaction, 's', 'guarded', async request => { assert.equal(request.approvalMode, undefined); return { decision: 'allow', permissionUpdates: [{}] }; }, new AbortController().signal);
  assert.deepEqual(answer, { optionId: 'project' });
  interaction.payload.options = [{ kind: 'allowOnce', optionId: 'once' }, { kind: 'deny', optionId: 'deny' }];
  await requestInteraction(interaction, 's', 'guarded', async request => { assert.equal(request.approvalMode, 'user-once'); return { decision: 'allow' }; }, new AbortController().signal);
});
test('AskUserQuestion modify result preserves answers/annotations instead of denying', async () => {
  const content = { questions: [{ question: 'Which?' }], answers: { 'Which?': 'A' }, annotations: { 'Which?': { preview: 'preview' } } };
  const answer = await requestInteraction({ interactionId: 'q', kind: 'userInput', payload: { questions: content.questions } }, 's', 'guarded', async request => { assert.equal(request.toolName, 'AskUserQuestion'); return { decision: 'modify', modifiedInput: content }; }, new AbortController().signal);
  assert.deepEqual(answer, { action: 'accept', content });
});
test('server questions strip wire-only keys and generic free text is returned directly', async () => {
  const answer = await requestInteraction({ interactionId: 'q', kind: 'userInput', payload: { prompt: 'Your answer?', freeText: true, options: [] } }, 's', 'guarded', async request => {
    assert.equal(request.ruleId, 'z-cli:server-question');
    assert.deepEqual(request.input.questions[0].options, []);
    return { decision: 'modify', modifiedInput: { answers: { 'Your answer?': 'typed answer' } } };
  }, new AbortController().signal);
  assert.deepEqual(answer, { freeText: 'typed answer' });
  await requestInteraction({ interactionId: 'q2', kind: 'userInput', payload: { questions: [{ question: 'Which?', header: 'Choose', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }] } }, 's', 'guarded', async request => {
    assert.deepEqual(request.input.questions[0].options, [{ label: 'A', description: 'A' }, { label: 'B', description: 'B' }]);
    return { decision: 'deny' };
  }, new AbortController().signal);
});
test('guide admission is reported as guide instead of queue', async () => {
  const { host } = harness(); await host.submitPrompt('/new', opts());
  const result = await host.sendInput('guide', { delivery: 'steer_active_turn' });
  assert.equal(result.kind, 'command_result'); assert.match(result.result.response, /当前轮/);
});
test('OAuth offers a provider picker and logout requires explicit picker confirmation', async () => {
  const { host, core } = harness();
  const picker = await host.submitPrompt('/login', opts()); assert.equal(picker.selection.items[0].command, '/login provider');
  const flow = await host.submitPrompt('/login provider', opts()); assert.match(flow.response, /https:\/\/example.test\/authorize/);
  const confirm = await host.submitPrompt('/logout', opts()); assert.equal(core.calls.some(c => c[0] === 'auth' && c[1] === 'logout'), false);
  await host.submitPrompt(confirm.selection.items[0].command, opts()); assert.ok(core.calls.some(c => c[0] === 'auth' && c[1] === 'logout' && c[2][0] === 'provider'));
});
test('/close lists without creating; running session asks then cancels before closing, retaining history', async () => {
  const { host, core, session } = harness();
  const picker = await host.submitPrompt('/close', opts()); assert.equal(picker.selection.items[0].command, '/close session-1');
  assert.equal(core.calls.some(c => c[0] === 'create'), false);
  await host.submitPrompt('/new', opts()); session.update({ control: { canStop: true } });
  const confirm = await host.submitPrompt('/close session-1', opts()); assert.equal(session.calls.some(c => c[0] === 'close'), false);
  const result = await host.submitPrompt(confirm.selection.items[0].command, opts());
  assert.ok(session.calls.findIndex(c => c[0] === 'cancel') < session.calls.findIndex(c => c[0] === 'close'));
  assert.equal(result.resetSessionProjection, true); assert.equal(host.getMainSessionId(), undefined);
});
test('new releases the old idle runtime before creating the next one', async () => {
  const { host, core, session } = harness(); await host.submitPrompt('/new', opts());
  core.createSession = async () => { assert.ok(session.calls.some(c => c[0] === 'close')); return new FakeSession('next-session'); };
  await host.submitPrompt('/new', opts()); assert.equal(host.getMainSessionId(), 'next-session');
});
test('switching preserves running background work and makes that visible', async () => {
  const { host, core, session } = harness(); await host.submitPrompt('/new', opts());
  session.update({ backgroundWorks: [{ workId: 'background-1', status: 'running' }] });
  core.createSession = async () => new FakeSession('next-session');
  const result = await host.submitPrompt('/new', opts());
  assert.match(result.response, /后台任务继续运行/); assert.ok(session.calls.some(c => c[0] === 'detach')); assert.equal(session.calls.some(c => c[0] === 'close'), false);
});
test('compaction uses the shared session lifecycle and propagates its error', async () => {
  const { host, session } = harness(); await host.submitPrompt('/new', opts());
  const options = opts(); session.compact = async signal => { assert.equal(signal, options.abortSignal); throw new Error('shared compact failed'); };
  await assert.rejects(host.submitPrompt('/compact', options), /shared compact failed/);
  assert.equal(session.calls.some(c => c[0] === 'cancel'), false);
});
test('row mapper deduplicates snapshots, recognizes all terminal states, and preserves tool output/diff history', () => {
  for (const [state, expected] of [['completedSuccess','success'], ['completedInterrupted','cancelled'], ['failed','error_during_execution']]) {
    const mapper = new FrameToEventMapper(), events = [], stateSnapshot = snapshot('s');
    stateSnapshot.rows.window = [row(1,'turnHeader',{ state, startedAt: 1, endedAt: 10 }), row(2,'assistantText',{text:'a',state:'complete'}), row(3,'assistantText',{text:'b',state:'complete'})];
    mapper.mapSnapshot(stateSnapshot, e => events.push(e)); mapper.mapSnapshot(stateSnapshot, e => events.push(e));
    assert.equal(events.filter(e => e.type === 'turn_complete').length, 1); assert.equal(events.find(e => e.type === 'turn_complete').payload.resultType, expected);
    assert.equal(events.filter(e => e.type === 'model_streaming' && e.payload.kind === 'text_delta').map(e => e.payload.delta).join(''), 'ab');
  }
  const diff = { kind: 'file_diff', filePath: 'a', additions: 1, deletions: 0, structuredPatch: [] };
  const restored = restoreRows([row(3,'toolCall',{toolCallId:'t',toolName:'Write',inputText:'{"path":"a"}',status:'success',output:{text:'done',display:diff}})]);
  assert.equal(restored[0].parts[0].output, 'done'); assert.deepEqual(restored[0].parts[0].resultDisplay, diff);
});
test('reconnect snapshot emits only the missing text suffix', () => {
  const mapper = new FrameToEventMapper(), events = [], s = snapshot('s');
  s.rows.window = [row(1, 'assistantText', { text: 'a', state: 'streaming' })]; mapper.mapSnapshot(s, e => events.push(e));
  mapper.mapSnapshot({ ...s, seq: 2, rows: { window: [row(1, 'assistantText', { text: 'abc', state: 'complete' })] } }, e => events.push(e), true);
  assert.equal(events.filter(e => e.payload.kind === 'text_delta').map(e => e.payload.delta).join(''), 'abc');
});
test('不可变行的增量直接透传追加文本，跳过长前缀比较', () => {
  const mapper = new FrameToEventMapper(), events = [], s = snapshot('s');
  const before = row(1, 'assistantText', { text: 'x'.repeat(100_000), state: 'streaming' });
  s.rows.window = [before]; mapper.mapSnapshot(s, e => events.push(e));
  const after = { ...before, text: `${before.text}tail` };
  mapper.mapSnapshot({ ...s, seq: 2, rows: { window: [after] } }, e => events.push(e), false, [after], [], [{ rowId: 1, path: 'text', append: 'tail' }]);
  assert.deepEqual(events.filter(e => e.type === 'model_streaming' && e.payload.kind === 'text_delta').map(e => e.payload.delta), ['x'.repeat(100_000), 'tail']);
});
