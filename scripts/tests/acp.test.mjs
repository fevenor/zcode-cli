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

test('first frame, chunk suffixes, tool final state and simultaneous sessions stay isolated', async t => {
  const f = await fixture(t); await f.initialize();
  const a = await f.create('/tmp/a'); const b = await f.create('/tmp/b');
  await Promise.all([a, b].map(({ sessionId }) => f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })));
  for (const { sessionId } of [a, b]) {
    const updates = f.updates.filter(u => u.sessionId === sessionId).map(u => u.update);
    assert.equal(updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text).join(''), `${sessionId}: first + last`);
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
  f.updates.length = 0;
  await f.request('session/load', { sessionId, cwd: '/tmp/acp-fixture', mcpServers: [] });
  assert.ok(f.updates.some(u => u.update.sessionUpdate === 'user_message_chunk' && u.update.content.text === 'history input'));
  assert.ok(f.updates.some(u => u.update.sessionUpdate === 'tool_call' && u.update.status === 'completed'));
  const child = await f.request('_zcode/fork_session', { sessionId, cwd: '/tmp/acp-fixture', mcpServers: [] });
  assert.notEqual(child.sessionId, sessionId);
  await f.request('session/close', { sessionId }); f.updates.length = 0;
  await f.request('session/resume', { sessionId, cwd: '/tmp/acp-fixture' });
  assert.equal(f.updates.filter(u => /message_chunk|thought_chunk|tool_call/.test(u.update.sessionUpdate)).length, 0);
  assert.equal((await f.request('session/list', {})).sessions.length, 2);
  await f.request('session/delete', { sessionId: child.sessionId });
  await f.request('session/delete', { sessionId });
  assert.equal((await f.request('session/list', {})).sessions.length, 0);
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
  f.core.behavior = async (session, _input, { signal }) => { started(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(session.closed, false); return session.result('cancelled'); };
  const running = f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'wait' }] }); await ready;
  await f.request('session/close', { sessionId });
  assert.equal((await running).stopReason, 'cancelled'); assert.equal(f.core.sessions.get(sessionId).closed, true);
});

test('EOF disposal cancels owned prompt, shares cleanup promise and never cancels external work', async t => {
  const f = await fixture(t); await f.initialize();
  const a = await f.create('/tmp/own'); const b = await f.create('/tmp/external');
  const external = f.core.sessions.get(b.sessionId); external.snapshot.control.canStop = true;
  let started; const ready = new Promise(resolve => started = resolve);
  f.core.behavior = async (session, _input, { signal }) => { started(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); return session.result('cancelled'); };
  const running = f.request('session/prompt', { sessionId: a.sessionId, prompt: [{ type: 'text', text: 'wait' }] }); await ready;
  const first = f.adapter.dispose(); const second = f.adapter.dispose();
  assert.equal(first, second); await first;
  assert.equal((await running).stopReason, 'cancelled'); assert.equal(external.cancelled, undefined); assert.equal(f.core.disposed, true);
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
