#!/usr/bin/env node
/**
 * 构建 ACP 和共享客户端后，从项目根目录执行以下命令。
 *   node scripts/tests/live-acp.mjs --exercise --mcp
 *   node scripts/tests/live-acp.mjs --bin ./dist/z-cli --exercise
 * 仅在本次新建的临时目录内创建会话。--exercise 会调用模型。
 * 报告只保留步骤、状态和清理结果，原始消息仅供内存中的断言使用。
 */
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, mkdir, rm } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import * as schema from '../../node_modules/@agentclientprotocol/sdk/dist/v1/schema/zod.gen.js';
const args = process.argv.slice(2);
const flag = key => args.includes(key);
const value = key => args[args.indexOf(key) + 1];
if (flag('--help')) { console.log('live-acp.mjs [--bin 可执行文件] [--exercise] [--mcp] [--fork] [--provider 账号] [--output 文件]\n在新建临时目录验证 ACP，--exercise 会调用模型。'); process.exit(0); }
const provider = flag('--provider') ? value('--provider') : 'account:bigmodel-start-plan';
if (!['account:bigmodel-start-plan', 'account:bigmodel-individual-coding-plan'].includes(provider) ||
    ['--bin', '--output'].some(key => flag(key) && (!value(key) || value(key).startsWith('--')))) {
  console.error('不支持的测试账号或参数不完整。'); process.exit(2);
}
const requiredModel = `${encodeURIComponent(provider)}/GLM-5.3-Flash`;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
await mkdir(resolve(root, 'playground'), { recursive: true });
const cwd = await mkdtemp(resolve(root, 'playground/acp-live-'));
const entry = flag('--bin') ? resolve(value('--bin')) : resolve(root, 'scripts/tests/acp-stdio.mjs');
const command = entry.endsWith('.js') || entry.endsWith('.mjs') ? process.execPath : entry;
const childArgs = entry === command ? ['acp'] : [entry, ...(flag('--bin') ? ['acp'] : [])];
const child = spawn(command, childArgs, { cwd: root, stdio: ['pipe', 'pipe', 'ignore'] });
const result = { steps: [], cleanup: {} };
const sessions = new Set();
const updates = [];
let reads = 0, answers = 0, selectedColor, onProgress;
function failure(error) {
  if (error?.code === 'ERR_ASSERTION') return '断言失败';
  if (error?.code === 'ENOENT') return '文件缺失';
  if (/timed out|超时/i.test(error?.message)) return '请求超时';
  if (/model|provider|reasoning/i.test(error?.message)) return '模型配置不可用';
  if (/permission|denied/i.test(error?.message)) return '权限不足';
  if (/quota|rate limit|429/i.test(error?.message)) return '调用额度或频率受限';
  if (error === protocolError) return '协议校验失败';
  if (Number.isInteger(error?.code)) return '服务端返回错误';
  return '操作未完成';
}
const pending = new Map(); let counter = 0; let protocolError; let exitInfo;
const exited = new Promise(resolve => child.once('close', code => { exitInfo = { code }; for (const waiter of pending.values()) waiter.reject(new Error('ACP process exited')); pending.clear(); resolve(exitInfo); }));
child.on('error', () => { protocolError = new Error('ACP 进程异常'); });
child.stdin.on('error', () => { protocolError = new Error('ACP 输入通道关闭'); });
function send(message) { child.stdin.write(JSON.stringify(message) + '\n'); }
createInterface({ input: child.stdout }).on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { protocolError = new Error('Non-JSON stdout'); return; }
  if (!message || typeof message !== 'object') { protocolError = new Error('无效消息'); return; }
  if ('method' in message) {
    if (message.method === 'session/update') {
      const parsed = schema.zSessionNotification.safeParse(message.params);
      if (!parsed.success) { protocolError = new Error('通知格式错误'); return; }
      if (message.params.sessionId === id) {
        const { update } = message.params;
        updates.push(update);
        if (['agent_message_chunk', 'agent_thought_chunk'].includes(update.sessionUpdate) && update.content?.text) onProgress?.();
      }
    } else if ('id' in message) {
      if (!id || message.params?.sessionId !== id) {
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: '未知测试会话' } });
        return;
      }
      if (message.method === 'session/request_permission') {
        if (!schema.zRequestPermissionRequest.safeParse(message.params).success) { protocolError = new Error('授权请求格式错误'); return; }
        const chosen = message.params.options.find(option => option.kind === 'allow_once');
        send({ jsonrpc: '2.0', id: message.id, result: { outcome: chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' } } });
      } else if (message.method === 'elicitation/create') {
        if (!schema.zCreateElicitationRequest.safeParse(message.params).success || !message.params.requestedSchema) { protocolError = new Error('问答格式错误'); return; }
        const content = {};
        for (const [key, property] of Object.entries(message.params.requestedSchema.properties ?? {})) {
          if (key.endsWith('_other')) continue;
          content[key] = property.type === 'array' ? [property.items?.anyOf?.[0]?.const ?? property.items?.enum?.[0] ?? 'fixture'] : property.oneOf?.[0]?.const ?? property.enum?.[0] ?? 'fixture';
          const label = property.oneOf?.[0]?.title ?? property.items?.anyOf?.[0]?.title ?? String(content[key]);
          selectedColor = /blue|蓝/i.test(label) ? 'blue' : /red|红/i.test(label) ? 'red' : undefined;
        }
        answers++;
        send({ jsonrpc: '2.0', id: message.id, result: { action: 'accept', content } });
      } else if (message.method === 'fs/read_text_file') {
        if (message.params.path !== `${cwd}/resource.txt`) send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Only fixture resource is available' } });
        else { reads++; send({ jsonrpc: '2.0', id: message.id, result: { content: 'ACP_EDITOR_RESOURCE_OK\n' } }); }
      } else if (message.method === '_zcode/request_input') send({ jsonrpc: '2.0', id: message.id, result: { action: 'decline' } });
      else send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Unsupported test client method' } });
    }
    return;
  }
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id);
  if (message.error) waiter.reject(Object.assign(new Error(message.error.message), message.error)); else waiter.resolve(message.result);
});
function request(method, params, timeout = method === 'session/prompt' ? 90000 : 50000) {
  if (exitInfo || child.stdin.destroyed) return Promise.reject(new Error('ACP 进程已退出'));
  const id = ++counter;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      if (method === 'session/prompt') send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: params.sessionId } });
      reject(new Error('请求超时'));
    }, timeout);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    send({ jsonrpc: '2.0', id, method, params });
  });
}
async function step(name, operation) {
  console.error(`[live-acp] ${name}`);
  try { const data = await operation(); if (protocolError) throw protocolError; result.steps.push({ name, ok: true }); return data; }
  catch (error) { result.steps.push({ name, ok: false, error: failure(error) }); throw error; }
}
const mcp = flag('--mcp') ? [{ name: 'acp-fixture', command: process.execPath, args: [resolve(root, 'scripts/tests/acp-mcp-fixture.mjs')], env: [{ name: 'ZCODE_ACP_MCP_LOG', value: `${cwd}/mcp-log.jsonl` }] }] : [];
let id;
const reply = () => updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text ?? '').join('');
async function prompt(text, blocks = []) {
  updates.length = 0;
  const response = await request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text }, ...blocks] });
  assert.equal(response.stopReason, 'end_turn');
  return reply();
}
const config = (res, name) => res.configOptions?.find(option => option.id === name);
const set = (configId, value) => request('session/set_config_option', { sessionId: id, configId, value });
function checkModel(res) {
  assert.equal(config(res, 'model')?.currentValue, requiredModel);
  assert.equal(config(res, 'reasoning_effort')?.currentValue, 'low');
}
try {
  await writeFile(`${cwd}/resource.txt`, 'ACP_RESOURCE_OK\n');
  await step('初始化', async () => {
    const response = await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true }, elicitation: { form: {} }, _meta: { zcode: { requestInput: true } } }, clientInfo: { name: 'zcode-live-test', version: '1' } });
    assert.ok(schema.zInitializeResponse.safeParse(response).success);
    assert.equal(response.protocolVersion, 1);
  });
  const created = await step('新建会话', async () => {
    const response = await request('session/new', { cwd, mcpServers: mcp });
    id = response.sessionId;
    assert.ok(id);
    sessions.add(id);
    return response;
  });
  await step('选择模型', async () => {
    assert.ok(config(created, 'model')?.options.some(option => option.value === requiredModel));
    const configured = await set('model', requiredModel);
    assert.equal(config(configured, 'model')?.currentValue, requiredModel);
    assert.ok(config(configured, 'reasoning_effort')?.options.some(option => option.value === 'low'));
  });
  await step('核实低推理强度', async () => checkModel(await set('reasoning_effort', 'low')));
  for (const mode of ['plan', 'build', 'edit', 'guarded']) await step(`切换模式 ${mode}`, async () => {
    const response = await set('mode', mode);
    assert.equal(config(response, 'mode')?.currentValue, mode);
    checkModel(response);
  });
  await step('列出测试会话', async () => {
    const response = await request('session/list', { cwd });
    assert.ok(response.sessions.some(session => session.sessionId === id && session.cwd === cwd));
  });
  if (flag('--exercise')) {
    await step('读取编辑器资源', async () => {
      const text = await prompt('请原样回复随附资源里的唯一标记，不要调用工具。', [{ type: 'resource_link', uri: pathToFileURL(`${cwd}/resource.txt`).href, name: 'resource.txt' }]);
      assert.ok(reads > 0);
      assert.match(text, /ACP_EDITOR_RESOURCE_OK/);
    });
    await step('双向问答', async () => {
      const text = await prompt('请调用 AskUserQuestion 工具，出一道单选题，选项标签必须是 red 和 blue。等我通过工具选择后，仅回复所选的英文单词。');
      assert.ok(answers && selectedColor);
      assert.ok(text.toLowerCase().includes(selectedColor));
    });
    if (mcp.length) await step('调用 MCP 测试工具', async () => {
      const before = await readFile(`${cwd}/mcp-log.jsonl`, 'utf8').catch(() => '');
      const text = await prompt('请实际调用 acp-fixture 的 MCP 工具 audit_echo，原样回复其返回标记，不要模拟。');
      const log = await readFile(`${cwd}/mcp-log.jsonl`, 'utf8');
      assert.match(log.slice(before.length), /tools\/call/);
      assert.match(text, /ACP_MCP_OK/);
    });
    await step('取消进行中的任务', async () => {
      let started = false;
      const cancel = () => send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: id } });
      onProgress = () => { started = true; onProgress = undefined; cancel(); };
      try {
        const response = await request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: '请直接从 1 数到 1000，每行写一个数字，禁止调用工具，不要省略。' }] }, 45000);
        assert.ok(started);
        assert.equal(response.stopReason, 'cancelled');
      } finally { onProgress = undefined; }
    });
    if (flag('--fork')) {
      const forked = await step('分叉会话', () => request('_zcode/fork_session', { cwd, sessionId: id, mcpServers: mcp }));
      assert.ok(forked.sessionId && forked.sessionId !== id);
      sessions.add(forked.sessionId);
      await step('关闭子会话', () => request('session/close', { sessionId: forked.sessionId }));
      await step('删除子会话', () => request('session/delete', { sessionId: forked.sessionId }));
      sessions.delete(forked.sessionId);
      result.cleanup.child = '已关闭并删除';
    }
  }
  // 空草稿可能尚未持久化，纯控制验证直接在已附加的会话上载入。
  if (flag('--exercise')) await step('关闭会话', () => request('session/close', { sessionId: id }));
  await step('加载会话历史', async () => {
    updates.length = 0;
    await request('session/load', { cwd, sessionId: id, mcpServers: mcp });
    if (flag('--exercise')) {
      assert.ok(updates.some(u => u.sessionUpdate === 'user_message_chunk'));
      assert.match(reply(), /ACP_EDITOR_RESOURCE_OK/);
    }
  });
  if (flag('--exercise')) await step('再次关闭会话', () => request('session/close', { sessionId: id }));
  await step('恢复不回放历史', async () => {
    updates.length = 0;
    await request('session/resume', { cwd, sessionId: id, mcpServers: mcp });
    assert.equal(updates.some(u => /^(user_message|agent_message|agent_thought)_chunk$/.test(u.sessionUpdate)), false);
  });
} catch (error) { result.error = failure(error); process.exitCode = 1; }
finally {
  for (const sessionId of [...sessions].reverse()) {
    try {
      if (result.error) await request('session/close', { sessionId }, 20000);
      await request('session/delete', { sessionId }, 20000);
      sessions.delete(sessionId);
    } catch { /* 进程退出后从唯一测试工作区核对并清理。 */ }
  }
  child.stdin.end();
  const timer = setTimeout(() => { if (!exitInfo) child.kill('SIGTERM'); }, 15000);
  const force = setTimeout(() => { if (!exitInfo) child.kill('SIGKILL'); }, 25000);
  const exit = await exited;
  clearTimeout(timer); clearTimeout(force);
  result.cleanup.process = exit.code === 0 ? '已退出' : '退出异常';
  if (exit.code !== 0 || protocolError) process.exitCode = 1;
  if (protocolError) result.error = '协议校验失败';
  try {
    const { ClientCore } = await import('../../packages/server-client/dist/index.js');
    const cleanupCore = new ClientCore({ rpcTimeoutMs: 15000 });
    try {
      await cleanupCore.connect();
      const projects = await cleanupCore.rpc('project', 'readProjects', { includeDeleted: false });
      const owned = projects.filter(project => {
        const paths = (project.roots ?? [project.primaryRoot]).filter(Boolean).map(item => typeof item === 'string' ? item : item.rootPath);
        return paths.length === 1 && paths[0] === cwd;
      });
      if (owned.length === 1) {
        const list = async () => (await cleanupCore.listSessions(cwd)).filter(session => session.cwd === cwd);
        for (const session of await list()) {
          await cleanupCore.closeSession(cwd, session.sessionId);
          const workspace = await cleanupCore.workspace(cwd);
          const ack = await cleanupCore.sendCommand(workspace, session.sessionId, 'deleteSession', {});
          assert.ok(['accepted', 'duplicate', 'noop'].includes(ack.status));
          sessions.delete(session.sessionId);
        }
        assert.equal((await list()).length, 0);
        result.cleanup.sessions = '已清理';
        const { releaseFixtureRuntime } = await import('../validation/release-fixture-runtime.mjs');
        result.cleanup.runtime = (await releaseFixtureRuntime(cleanupCore, cwd)).state;
        await cleanupCore.rpc('project', 'deleteProject', owned[0].id);
        result.cleanup.project = '已删除';
      } else {
        assert.equal(owned.length, 0);
        assert.equal(sessions.size, 0);
        result.cleanup.project = '未登记';
      }
    } finally { await cleanupCore.dispose(); }
  } catch (error) { result.cleanup.error = failure(error); process.exitCode = 1; }
  try {
    await rm(cwd, { recursive: true, force: true });
    result.cleanup.directory = '已删除';
  } catch { result.cleanup.directory = '删除失败'; process.exitCode = 1; }
  result.ok = !process.exitCode;
  const report = JSON.stringify(result, null, 2);
  if (flag('--output')) {
    try {
      const path = resolve(value('--output'));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, report + '\n');
    } catch { console.error('无法写入测试报告。'); process.exitCode = 1; }
  }
  console.log(report);
}
