import test from 'node:test';
import assert from 'node:assert/strict';
import { client, RequestError } from '@agentclientprotocol/sdk';
import { ZCodeAcpAgent, createAcpApp } from '../../packages/acp/dist/index.js';
import { SessionProjector } from '../../packages/acp/dist/projection.js';
import { mcpServers } from '../../packages/acp/dist/content.js';
import { requestInteraction } from '../../packages/acp/dist/interactions.js';
import { FakeCore, row, catalog } from './acp-fixtures.mjs';
import * as schema from '../../node_modules/@agentclientprotocol/sdk/dist/v1/schema/zod.gen.js';

async function fixture(t, capabilities = {}, handlers = {}) {
  const core = new FakeCore();
  const adapter = new ZCodeAcpAgent({}, core);
  const updates = [];
  const app = client().onNotification('session/update', ({ params }) => { assert.equal(schema.zSessionNotification.safeParse(params).success, true); updates.push(params); });
  for (const [method, handler] of Object.entries(handlers)) app.onRequest(method, handler);
  const connection = app.connect(createAcpApp(adapter));
  t.after(async () => { connection.close(); await connection.closed; await adapter.dispose(); });
  const request = (method, params) => connection.agent.request(method, params);
  const initialize = () => request('initialize', { protocolVersion: 1, clientCapabilities: capabilities, clientInfo: { name: 'test', version: '1' } });
  return { core, adapter, updates, connection, request, initialize, create: async (cwd = '/tmp/acp-fixture', options = {}) => request('session/new', { cwd, mcpServers: [], ...options }) };
}

test('SDK enforces initialization, parameters and authentication contract', async t => {
  const f = await fixture(t);
  await assert.rejects(f.create(), e => e.code === -32600);
  const result = await f.initialize();
  assert.equal(schema.zInitializeResponse.safeParse(result).success, true);
  assert.equal(result.agentCapabilities.promptCapabilities.image, true);
  await assert.rejects(f.create('relative'), e => e.code === -32602);
  await assert.rejects(f.request('authenticate', { methodId: 'bogus' }), e => e.code === -32602);
  await assert.rejects(f.request('session/set_mode', { sessionId: 'unknown', modeId: 'guarded' }), e => e.code === -32002);
  await assert.rejects(f.request('zcode/list_models', {}), e => e.code === -32601);
  const models = await f.request('_zcode/list_models', {});
  assert.equal(models.models.length, 2);
});

test('new returns standard config and model switches reset incompatible effort', async t => {
  const f = await fixture(t); await f.initialize();
  const created = await f.create();
  assert.equal(schema.zNewSessionResponse.safeParse(created).success, true);
  assert.equal(created.modes.availableModes.length, 5);
  assert.equal(created.configOptions.find(o => o.id === 'reasoning_effort').currentValue, 'high');
  const next = await f.request('session/set_config_option', { sessionId: created.sessionId, configId: 'model', value: 'test%2Fprovider/model%2Fb' });
  assert.equal(next.configOptions.find(o => o.id === 'reasoning_effort').currentValue, 'medium');
  await assert.rejects(f.request('session/set_config_option', { sessionId: created.sessionId, configId: 'reasoning_effort', value: 'high' }), e => e.code === -32602);
  assert.equal(f.core.sessions.get(created.sessionId).snapshot.config.thought, 'medium');
  await f.request('session/set_mode', { sessionId: created.sessionId, modeId: 'plan' });
  assert.ok(f.updates.some(u => u.update.sessionUpdate === 'current_mode_update' && u.update.currentModeId === 'plan'));
  assert.ok(f.updates.some(u => u.update.sessionUpdate === 'config_option_update' && u.update.configOptions.length === 3));
});

test('MCP configs reach core without metadata loss or shell interpolation', async t => {
  const f = await fixture(t); await f.initialize();
  const servers = [{ name: 'stdio', command: '/usr/bin/node', args: ['literal;$(no)'], env: [{ name: 'TEST', value: 'a b' }] }, { name: 'remote', type: 'http', url: 'http://127.0.0.1:1234/mcp', headers: [{ name: 'X-Test', value: 'yes' }] }];
  await f.create('/tmp/acp-fixture', { mcpServers: servers, additionalDirectories: ['/tmp/acp-other'] });
  assert.equal(f.core.creates[0].options.mcpServers[0].args[0], 'literal;$(no)');
  assert.deepEqual(f.core.creates[0].options.mcpServers[0].env, servers[0].env);
  assert.equal(f.core.creates[0].options.mcpServers[0].isolation, 'session');
  assert.equal(f.core.creates[0].options.mcpServers[1].type, 'http');
  assert.deepEqual(f.core.creates[0].options.additionalDirectories, ['/tmp/acp-other']);
  assert.throws(() => mcpServers([...servers, servers[0]]), e => e.code === -32602);
});

test('resource links use editor unsaved contents; images upload; unsupported audio fails before submit', async t => {
  const reads = [];
  const f = await fixture(t, { fs: { readTextFile: true } }, { 'fs/read_text_file': ({ params }) => { reads.push(params); return { content: 'unsaved editor contents' }; } });
  await f.initialize(); const { sessionId } = await f.create();
  await f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Inspect' }, { type: 'resource_link', uri: 'file:///tmp/acp-fixture/a.txt', name: 'a.txt' }, { type: 'image', mimeType: 'image/png', data: 'aGk=' }] });
  const session = f.core.sessions.get(sessionId);
  assert.equal(reads[0].path, '/tmp/acp-fixture/a.txt');
  assert.match(session.submissions[0].text, /unsaved editor contents/);
  assert.equal(session.submissions[0].attachments.length, 1);
  assert.deepEqual([...session.uploads[0].data], [104, 105]);
  await assert.rejects(f.request('session/prompt', { sessionId, prompt: [{ type: 'audio', mimeType: 'audio/wav', data: 'aGk=' }] }), e => e.code === -32602);
  assert.equal(session.submissions.length, 1);
});

test('ACP 请求取消后中止编辑器读取，不再提交任务', async t => {
  const f = await fixture(t, { fs: { readTextFile: true } });
  await f.initialize(); const { sessionId } = await f.create();
  let requestSignal; let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  f.adapter.clientRpc = { request: (_method, _params, signal) => {
    requestSignal = signal; markStarted();
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Request aborted', 'AbortError')), { once: true }));
  } };
  const controller = new AbortController();
  const pending = f.adapter.sessionPrompt({ sessionId, prompt: [{ type: 'resource_link', uri: 'file:///tmp/acp-fixture/a.txt', name: 'a.txt' }] }, controller.signal);
  await started; controller.abort();
  assert.equal((await pending).stopReason, 'cancelled');
  assert.equal(requestSignal.aborted, true);
  assert.equal(f.core.sessions.get(sessionId).submissions.length, 0);
});

test('编辑器忽略取消并迟到返回时也不再提交任务', async t => {
  const f = await fixture(t, { fs: { readTextFile: true } });
  await f.initialize(); const { sessionId } = await f.create();
  let finishRead; let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const result = new Promise(resolve => { finishRead = resolve; });
  f.adapter.clientRpc = { request: () => { markStarted(); return result; } };
  const controller = new AbortController();
  const pending = f.adapter.sessionPrompt({ sessionId, prompt: [{ type: 'resource_link', uri: 'file:///tmp/acp-fixture/a.txt', name: 'a.txt' }] }, controller.signal);
  await started; controller.abort(); finishRead({ content: 'late result' });
  assert.equal((await pending).stopReason, 'cancelled');
  assert.equal(f.core.sessions.get(sessionId).submissions.length, 0);
});

test('first frame, chunk suffixes, tool final state and simultaneous sessions stay isolated', async t => {
  const f = await fixture(t); await f.initialize();
  const a = await f.create('/tmp/a'); const b = await f.create('/tmp/b');
  await Promise.all([a, b].map(({ sessionId }) => f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })));
  for (const { sessionId } of [a, b]) {
    const updates = f.updates.filter(u => u.sessionId === sessionId).map(u => u.update);
    assert.equal(updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text).join(''), `${sessionId}: first + last`);
    const answerChunks = updates.filter(u => u.sessionUpdate === 'agent_message_chunk');
    assert.ok(answerChunks.every(u => u.messageId === 'row-4'));
    assert.equal(updates.filter(u => u.sessionUpdate === 'user_message_chunk').length, 0, 'the editor must not receive its own prompt echo');
    assert.equal(updates.filter(u => u.sessionUpdate === 'agent_thought_chunk').map(u => u.content.text).join(''), 'thinking');
    assert.ok(updates.some(u => u.sessionUpdate === 'tool_call' && u.status === 'in_progress'));
    assert.ok(updates.some(u => u.sessionUpdate === 'tool_call_update' && u.status === 'completed' && u.content[0].content.text === 'file contents'));
    assert.ok(updates.some(u => u.sessionUpdate === 'usage_update' && u.used === 20));
    assert.ok(updates.some(u => u.sessionUpdate === 'plan' && u.entries[0].status === 'completed'));
  }
});

test('load replays users, assistant and tools; resume omits conversation history; lifecycle works', async t => {
  const f = await fixture(t); await f.initialize(); const { sessionId } = await f.create();
  await f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'history input' }] });
  await f.request('session/close', { sessionId });
  assert.equal(f.updates.some(u => u.update.sessionUpdate === 'agent_message_chunk' && u.update.content?.text?.startsWith('Server connection error:')), false, 'normal close must not look like a server failure');
  f.updates.length = 0;
  await f.request('session/load', { sessionId, cwd: '/tmp/acp-fixture', mcpServers: [] });
  assert.ok(f.updates.some(u => u.update.sessionUpdate === 'user_message_chunk' && u.update.content.text === 'history input'));
  assert.ok(f.updates.some(u => u.update.sessionUpdate === 'tool_call' && u.update.status === 'completed'));
  const child = await f.request('_zcode/fork_session', { sessionId, cwd: '/tmp/acp-fixture', mcpServers: [] });
  assert.notEqual(child.sessionId, sessionId);
  await f.request('session/close', { sessionId }); f.updates.length = 0;
  f.core.sessions.get(sessionId).historyPagesYielded = 0;
  await f.request('session/resume', { sessionId, cwd: '/tmp/acp-fixture' });
  assert.equal(f.updates.filter(u => /message_chunk|thought_chunk|tool_call/.test(u.update.sessionUpdate)).length, 0);
  assert.equal(f.core.sessions.get(sessionId).historyPagesYielded, 0, 'resume must not page through history');
  assert.equal((await f.request('session/list', {})).sessions.length, 2);
  await f.request('session/delete', { sessionId: child.sessionId });
  await f.request('session/delete', { sessionId });
  assert.equal((await f.request('session/list', {})).sessions.length, 0);
});

test('实时显示其他客户端输入，过滤本地编辑器回显', async t => {
  const f = await fixture(t); await f.initialize(); const { sessionId } = await f.create();
  await f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'local prompt' }] });
  const session = f.core.sessions.get(sessionId);
  session.rows = [...session.rows, row(5, 'userInput', { text: 'remote prompt', clientId: 'another-editor' })];
  session.emit(); await f.adapter.flush();
  const userUpdates = f.updates.filter(u => u.sessionId === sessionId && u.update.sessionUpdate === 'user_message_chunk');
  assert.deepEqual(userUpdates.map(u => u.update.content.text), ['remote prompt']);
  assert.equal(userUpdates[0].update.messageId, 'row-5');
});

test('正序回放历史时等当前页发送完成再读取下一页', async () => {
  const core = new FakeCore();
  const adapter = new ZCodeAcpAgent({}, core);
  await adapter.initialize({ protocolVersion: 1, clientCapabilities: {} });
  const session = await core.createSession('/tmp/acp-fixture', {});
  session.rows = [row(1, 'assistantText', { text: 'first' }), row(2, 'assistantText', { text: 'second' }), row(3, 'assistantText', { text: 'third' })];
  session.emit(); session.historyPageSize = 1;
  let releaseFirst;
  let notifyFirst;
  const firstNotification = new Promise(resolve => { notifyFirst = resolve; });
  const blocked = new Promise(resolve => { releaseFirst = resolve; });
  const updates = [];
  adapter.notify = async (_method, params) => { updates.push(params.update); if (updates.length === 1) { notifyFirst(); await blocked; } };
  const loading = adapter.sessionLoad({ sessionId: session.id, cwd: session.cwd, mcpServers: [] });
  await firstNotification;
  assert.equal(session.historyPagesYielded, 1, 'the loader must wait for each page to flush');
  session.rows[2] = { ...session.rows[2], text: 'third updated' };
  session.emit();
  releaseFirst();
  await loading;
  assert.deepEqual(updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text), ['first', 'second', 'third', ' updated']);
  assert.deepEqual(updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.messageId), ['row-1', 'row-2', 'row-3', 'row-3']);
  assert.equal(session.historyPagesYielded, 3);
  await adapter.dispose();
});

test('回放期间拒绝新输入，同步到达的历史行只发送一次', async () => {
  const core = new FakeCore();
  const adapter = new ZCodeAcpAgent({}, core);
  await adapter.initialize({ protocolVersion: 1, clientCapabilities: {} });
  const session = await core.createSession('/tmp/acp-fixture', {});
  session.rows = [row(1, 'assistantText', { text: 'history' })];
  session.emit();
  let resumeHistory;
  let historyStarted;
  const started = new Promise(resolve => { historyStarted = resolve; });
  const held = new Promise(resolve => { resumeHistory = resolve; });
  const messages = [];
  adapter.notify = async (_method, { update }) => {
    if (update.sessionUpdate === 'agent_message_chunk') messages.push(update.content.text);
  };
  session.historyPages = async function* () { historyStarted(); await held; yield structuredClone(this.rows); };
  const loading = adapter.sessionLoad({ sessionId: session.id, cwd: session.cwd, mcpServers: [] });
  await started;
  await assert.rejects(adapter.sessionPrompt({ sessionId: session.id, prompt: [{ type: 'text', text: 'too early' }] }), e => e.code === -32003);
  assert.equal(session.submissions.length, 0);
  session.rows.push(row(2, 'assistantText', { text: '同步到达' }));
  session.emit();
  resumeHistory();
  await loading;
  assert.deepEqual(messages, ['history', '同步到达']);
  assert.equal((await adapter.sessionPrompt({ sessionId: session.id, prompt: [{ type: 'text', text: 'ready' }] })).stopReason, 'end_turn');
  assert.equal(session.submissions.length, 1);
  await adapter.dispose();
});

test('加载时区分省略附加目录与显式清空目录', async t => {
  const f = await fixture(t); await f.initialize(); const { sessionId } = await f.create();
  await f.request('session/close', { sessionId });
  await f.request('session/load', { sessionId, cwd: '/tmp/acp-fixture', mcpServers: [] });
  assert.equal(Object.hasOwn(f.core.loads.at(-1).options, 'additionalDirectories'), false);
  await f.request('session/close', { sessionId });
  await f.request('session/load', { sessionId, cwd: '/tmp/acp-fixture', mcpServers: [], additionalDirectories: [] });
  assert.deepEqual(f.core.loads.at(-1).options.additionalDirectories, []);
});

test('permission preserves option IDs and never promotes custom permission to allow_always', async () => {
  let sent;
  const answer = await requestInteraction('session', { kind: 'permission', interactionId: 'perm', payload: { toolName: 'Bash', toolCallId: 'tool', summary: 'Run command', options: [{ optionId: 'only-this', kind: 'allowOnce', label: 'Once' }, { optionId: 'no', kind: 'deny', label: 'Deny' }, { optionId: 'privileged', kind: 'custom', label: 'Full access' }] } }, {}, { request: async (_method, params) => { sent = params; return { outcome: { outcome: 'selected', optionId: 'only-this' } }; } }, async () => {}, new AbortController().signal);
  assert.equal(schema.zRequestPermissionRequest.safeParse(sent).success, true);
  assert.deepEqual(sent.options.map(o => o.optionId), ['only-this', 'no']);
  assert.deepEqual(answer, { optionId: 'only-this' });
});

test('standard elicitation maps multiple questions, multiselect and free text to server content', async () => {
  let sent;
  const payload = { prompt: 'Pick', freeText: true, input: { questions: ['source'] }, questions: [{ header: 'Color', question: 'Which color?', options: [{ value: 'red', label: 'Red' }] }, { header: 'Tags', question: 'Which tags?', multiSelect: true, options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }] };
  const answer = await requestInteraction('session', { interactionId: 'q', kind: 'userInput', payload }, { elicitation: { form: {} } }, { request: async (method, params) => { assert.equal(method, 'elicitation/create'); sent = params; return { action: 'accept', content: { question_0_other: 'blue', question_1: ['a', 'b'] } }; } }, async () => {}, new AbortController().signal);
  assert.equal(schema.zCreateElicitationRequest.safeParse(sent).success, true);
  assert.deepEqual(answer.content.answers, { 'Which color?': 'blue', 'Which tags?': 'a, b' });
  assert.deepEqual(answer.content.questions, ['source']);
});

test('unsupported input client receives visible explanation and decline', async () => {
  const updates = [];
  const answer = await requestInteraction('s', { interactionId: 'q', kind: 'userInput', payload: { prompt: 'Choose', freeText: true } }, {}, { request: async () => { throw new Error('unexpected request'); } }, async update => updates.push(update), new AbortController().signal);
  assert.equal(answer.action, 'decline'); assert.match(updates[0].content.text, /does not support/);
});

test('concurrent prompt rejected and cancellation returns cancelled after active work settles', async t => {
  const f = await fixture(t); await f.initialize(); const { sessionId } = await f.create();
  let started; const ready = new Promise(r => started = r);
  f.core.behavior = async (session, _input, { signal }) => { started(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); return session.result('cancelled'); };
  const running = f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'wait' }] });
  await ready;
  await assert.rejects(f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'second' }] }), e => e.code === -32003);
  await f.connection.agent.notify('session/cancel', { sessionId });
  assert.equal((await running).stopReason, 'cancelled');
});

test('ACP 文本增量只发送新增内容，移除旧行后可以重新回放', () => {
  const projector = new SessionProjector();
  const initial = row(3, 'assistantText', { text: 'a'.repeat(100_000) });
  projector.seed([initial]);
  const next = { ...initial, text: initial.text + '尾部' };
  const updates = projector.project([next], false, undefined, [{ rowId: 3, path: 'text', append: '尾部' }]);
  assert.deepEqual(updates.map(update => update.content.text), ['尾部']);
  assert.deepEqual(projector.project([{ ...next }]), []);
  projector.removeRows([3]);
  assert.equal(projector.project([next])[0].content.text.length, next.text.length);
});
test('projector removes completed plan and deduplicates reconnect snapshots', () => {
  const projector = new SessionProjector();
  const rows = [row(1, 'assistantText', { text: 'hello' })];
  assert.equal(projector.project(rows).length, 1); assert.equal(projector.project(rows).length, 0);
  projector.state({ plan: { items: [{ content: 'One', status: 'pending' }] } });
  assert.deepEqual(projector.state({ plan: null }).find(u => u.sessionUpdate === 'plan').entries, []);
});

test('prompt permission is wired through SDK callback and preserves selected server answer', async t => {
  let callback;
  const f = await fixture(t, {}, { 'session/request_permission': ({ params }) => { callback = params; return { outcome: { outcome: 'selected', optionId: 'deny-original' } }; } });
  await f.initialize(); const { sessionId } = await f.create();
  f.core.behavior = async (session, _input, options) => {
    const answer = await options.onInteraction({ interactionId: 'p', kind: 'permission', payload: { toolName: 'Write', toolCallId: 't', summary: 'Write fixture', options: [{ optionId: 'allow-original', kind: 'allowOnce', label: 'Allow' }, { optionId: 'deny-original', kind: 'deny', label: 'Deny' }] } }, options.signal);
    session.answers.push(answer); return session.result('completed');
  };
  await f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'permission' }] });
  assert.equal(callback.options[1].optionId, 'deny-original');
  assert.deepEqual(f.core.sessions.get(sessionId).answers, [{ optionId: 'deny-original' }]);
});

test('load handles already-pending interaction exactly once without a new model prompt', async t => {
  let calls = 0;
  const f = await fixture(t, { elicitation: { form: {} } }, { 'elicitation/create': () => { calls++; return { action: 'accept', content: { answer: 'hello' } }; } });
  await f.initialize(); const { sessionId } = await f.create();
  await f.request('session/close', { sessionId });
  const session = f.core.sessions.get(sessionId);
  session.snapshot.pendingInteractions = [{ interactionId: 'input', kind: 'userInput', payload: { prompt: 'Say hello', freeText: true } }];
  await f.request('session/load', { sessionId, cwd: session.cwd, mcpServers: [] });
  for (let i = 0; i < 20 && !session.answers.length; i++) await new Promise(resolve => setTimeout(resolve, 1));
  session.emit(); session.emit();
  assert.equal(calls, 1); assert.equal(session.answers[0].answer.freeText, 'hello'); assert.equal(session.submissions.length, 0);
});

test('close cancels an owned prompt and waits before freeing runtime', async t => {
  const f = await fixture(t); await f.initialize(); const { sessionId } = await f.create();
  let started; const ready = new Promise(resolve => started = resolve);
  f.core.behavior = async (session, _input, { signal }) => { started(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(session.closed, true); return session.result('cancelled'); };
  const running = f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'wait' }] }); await ready;
  await f.request('session/close', { sessionId });
  assert.equal((await running).stopReason, 'cancelled'); assert.equal(f.core.sessions.get(sessionId).closed, true);
  assert.deepEqual(f.core.sessions.get(sessionId).closeCalls.at(-1), { cancelRunning: true });
});

test('显式关闭会话时释放后台任务并保留历史', async t => {
  const f = await fixture(t); await f.initialize(); const { sessionId } = await f.create();
  const session = f.core.sessions.get(sessionId);
  session.rows = [row(1, 'assistantText', { text: 'persistent answer' })]; session.emit();
  session.snapshot.backgroundWorks = [{ workId: 'background-1', kind: 'bash', status: 'running' }];
  session.emit();
  await f.request('session/close', { sessionId });
  assert.deepEqual(session.closeCalls.at(-1), { cancelRunning: true });
  assert.equal(session.closed, true);
  assert.equal(session.rows[0].text, 'persistent answer');
  assert.equal(f.updates.some(u => u.sessionId === sessionId && u.update.sessionUpdate === 'agent_message_chunk' && u.update.content?.text?.startsWith('Server connection error:')), false);
});

test('输入流结束时分离活动会话并保留服务端任务', async t => {
  const f = await fixture(t); await f.initialize();
  const a = await f.create('/tmp/own'); const b = await f.create('/tmp/external');
  const external = f.core.sessions.get(b.sessionId); external.snapshot.control.canStop = true;
  let started; const ready = new Promise(resolve => started = resolve);
  f.core.behavior = async (session, _input, { signal }) => { started(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); return session.result('cancelled'); };
  const running = f.request('session/prompt', { sessionId: a.sessionId, prompt: [{ type: 'text', text: 'wait' }] }); await ready;
  const first = f.adapter.dispose(); const second = f.adapter.dispose();
  assert.equal(first, second); await first;
  await assert.rejects(running, e => e.code === -32001 && /detached/.test(e.message));
  assert.equal(f.core.sessions.get(a.sessionId).cancelled, undefined);
  assert.equal(external.cancelled, undefined); assert.equal(external.detached, true); assert.equal(f.core.disposed, true);
});

test('断开 ACP 连接后已提交的任务继续执行', async t => {
  const f = await fixture(t); await f.initialize(); const { sessionId } = await f.create();
  const session = f.core.sessions.get(sessionId);
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  f.core.behavior = async (_session, _input, { signal }) => { started(); await new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('prompt was aborted')), { once: true }); }); };
  const running = f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'continue remotely' }] });
  await ready;
  f.connection.close(); await f.connection.closed; await f.adapter.dispose();
  await assert.rejects(running);
  assert.equal(session.cancelled, undefined);
  assert.equal(session.closed, false);
  assert.equal(session.detached, true);
});

test('提交后仅使用 session/cancel 显式停止任务', async t => {
  const f = await fixture(t); await f.initialize(); const { sessionId } = await f.create();
  let taskSignal; let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  f.core.behavior = async (session, _input, options) => {
    taskSignal = options.signal;
    markStarted();
    await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
    return session.result('cancelled');
  };
  const requestController = new AbortController();
  const pending = f.adapter.sessionPrompt({ sessionId, prompt: [{ type: 'text', text: 'wait for explicit cancellation' }] }, requestController.signal);
  await started; requestController.abort();
  assert.equal(taskSignal.aborted, false);
  assert.equal(f.core.sessions.get(sessionId).cancelled, undefined);
  await f.adapter.sessionCancel({ sessionId });
  assert.equal((await pending).stopReason, 'cancelled');
  assert.equal(taskSignal.aborted, true);
});

test('重新连接 ACP 后接手断连时尚未回答的问题', async t => {
  let interactionStarted;
  const started = new Promise(resolve => { interactionStarted = resolve; });
  const f = await fixture(t, { elicitation: { form: {} } }, {
    'elicitation/create': () => { interactionStarted(); return new Promise(() => {}); },
  });
  await f.initialize(); const { sessionId } = await f.create();
  const session = f.core.sessions.get(sessionId);
  let interactionSignal; let interactionEnded;
  const ended = new Promise(resolve => { interactionEnded = resolve; });
  let taskSignal;
  f.core.behavior = async (current, _input, options) => {
    taskSignal = options.signal;
    const interaction = { interactionId: 'input', kind: 'userInput', payload: { prompt: 'Choose', freeText: true }, anchorRowId: null };
    current.snapshot.pendingInteractions = [interaction];
    current.emit();
    const controller = new AbortController();
    interactionSignal = AbortSignal.any([controller.signal, options.interactionSignal]);
    void options.onInteraction(interaction, interactionSignal).catch(() => interactionEnded());
    await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
    current.cancelled = true;
    return current.result('cancelled');
  };
  const running = f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'continue after a question' }] });
  await started; f.connection.close(); await f.connection.closed; await ended;
  assert.equal(interactionSignal.aborted, true);
  assert.equal(taskSignal.aborted, false);
  await f.adapter.dispose();
  await assert.rejects(running);
  assert.equal(session.cancelled, undefined);
  assert.equal(session.closed, false);
  assert.equal(session.detached, true);
  assert.equal(session.snapshot.control.canStop, true);
  assert.equal(session.snapshot.pendingInteractions.length, 1);

  const resumed = new ZCodeAcpAgent({}, f.core);
  await resumed.initialize({ protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
  let replayedInput = false;
  resumed.clientRpc = { request: async method => { assert.equal(method, 'elicitation/create'); replayedInput = true; return { action: 'accept', content: { answer: 'ready' } }; } };
  await resumed.sessionResume({ sessionId, cwd: session.cwd, mcpServers: [] });
  for (let i = 0; i < 20 && !session.answers.length; i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(replayedInput, true);
  assert.equal(session.answers[0].answer.content.answer, 'ready');
  assert.equal(session.snapshot.pendingInteractions.length, 0);
  await resumed.dispose();
});

test('cancellation cannot mask a server transport failure as cancelled', async t => {
  const f = await fixture(t); await f.initialize(); const { sessionId } = await f.create();
  let started; const ready = new Promise(resolve => started = resolve);
  f.core.behavior = async (_session, _input, { signal }) => { started(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); throw new Error('Cancellation acknowledgement lost'); };
  const pending = f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'wait' }] });
  await ready; await f.connection.agent.notify('session/cancel', { sessionId });
  await assert.rejects(pending, e => e.code === -32001 && /acknowledgement lost/.test(e.message));
});

test('compact completes only when authoritative core completion resolves', async t => {
  const f = await fixture(t); await f.initialize(); const { sessionId } = await f.create();
  let finish; let started; const ready = new Promise(resolve => started = resolve);
  f.core.sessions.get(sessionId).compact = async () => { started(); await new Promise(resolve => finish = resolve); };
  let done = false;
  const pending = f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '/compact' }] }).then(result => { done = true; return result; });
  await ready; await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(done, false);
  finish(); assert.equal((await pending).stopReason, 'end_turn');
});

test('ACP 发送失败会唤醒正在等待的请求并拒绝后续输入', async t => {
  const f = await fixture(t); await f.initialize(); const { sessionId } = await f.create();
  const session = f.core.sessions.get(sessionId);
  let rejectWrite;
  f.adapter.notify = () => new Promise((_resolve, reject) => { rejectWrite = reject; });
  session.rows = [row(1, 'assistantText', { text: '测试' })];
  session.emit();
  const flushed = f.adapter.flush();
  rejectWrite(new Error('输出通道已关闭'));
  await assert.rejects(flushed, /输出通道已关闭/);
  await assert.rejects(f.adapter.sessionPrompt({ sessionId, prompt: [{ type: 'text', text: '测试' }] }), /输出通道已关闭/);
  assert.equal(session.submissions.length, 0);
});

test('ACP 通知队列在连续发送和回收后保持顺序', async t => {
  const f = await fixture(t); await f.initialize(); const { sessionId } = await f.create();
  const session = f.core.sessions.get(sessionId);
  const ids = [];
  f.adapter.notify = async (_method, { update }) => {
    if (update.sessionUpdate === 'agent_message_chunk') ids.push(update.messageId);
  };
  for (let batch = 0; batch < 3; batch++) {
    session.rows = Array.from({ length: 1600 }, (_, i) => row(batch * 1600 + i, 'assistantText', { text: '测试' }));
    session.emit();
    await f.adapter.flush();
  }
  assert.deepEqual(ids, Array.from({ length: 4800 }, (_, i) => `row-${i}`));
});

test('ACP 通知积压超限后拒绝新输入，仍可显式关闭会话', async t => {
  const f = await fixture(t); await f.initialize(); const { sessionId } = await f.create();
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  f.adapter.notify = async () => blocked;
  const session = f.core.sessions.get(sessionId);
  session.rows = Array.from({ length: 5000 }, (_, index) => row(index + 10, 'assistantText', { text: 'x' }));
  session.emit();
  await assert.rejects(f.adapter.flush(), /backlog exceeded/);
  await assert.rejects(f.adapter.sessionPrompt({ sessionId, prompt: [{ type: 'text', text: 'must not submit' }] }), /backlog exceeded/);
  assert.equal(session.submissions.length, 0);
  await f.request('session/close', { sessionId });
  release();
});

test('SDK NDJSON rejects malformed JSON and batches, handles split UTF-8 and clean EOF', async () => {
  const { ndJsonStream } = await import('@agentclientprotocol/sdk');
  const incoming = new TransformStream();
  const writer = incoming.writable.getWriter();
  const outputs = [];
  const output = new WritableStream({ write(bytes) { outputs.push(Buffer.from(bytes).toString()); } });
  const core = new FakeCore(); const adapter = new ZCodeAcpAgent({}, core);
  const connection = createAcpApp(adapter).connect(ndJsonStream(output, incoming.readable));
  await writer.write(new TextEncoder().encode('{bad}\n[]\n'));
  const message = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: '中文客户端', version: '1' } } }) + '\n');
  const split = message.indexOf(Buffer.from('中')) + 1;
  await writer.write(message.subarray(0, split)); await writer.write(message.subarray(split));
  for (let i = 0; i < 30 && outputs.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(JSON.parse(outputs[0]).error.code, -32700); assert.equal(JSON.parse(outputs[1]).error.code, -32600);
  assert.equal(JSON.parse(outputs[2]).id, 7); assert.equal(JSON.parse(outputs[2]).result.protocolVersion, 1);
  await writer.close(); await connection.closed; await adapter.dispose(); assert.equal(core.disposed, true);
});
