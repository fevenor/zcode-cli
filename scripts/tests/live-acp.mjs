#!/usr/bin/env node
/**
 * Run from repo root after building ACP and server-client:
 *   node scripts/tests/live-acp.mjs --exercise --mcp
 *   node scripts/tests/live-acp.mjs --bin ./dist/z-cli --exercise
 * Creates only a fresh playground workspace and its own sessions. --exercise invokes models.
 * JSON output goes to --output PATH, otherwise stdout. MCP never invokes a shell.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import * as schema from '../../node_modules/@agentclientprotocol/sdk/dist/v1/schema/zod.gen.js';
const args = process.argv.slice(2);
const flag = key => args.includes(key);
const value = key => args[args.indexOf(key) + 1];
if (flag('--help')) { console.log('live-acp.mjs [--bin executable] [--exercise] [--mcp] [--fork] [--output file]\nUses a new playground workspace; --exercise invokes model turns.'); process.exit(0); }
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
await mkdir(resolve(root, 'playground'), { recursive: true });
const cwd = await mkdtemp(resolve(root, 'playground/acp-live-')); 
await writeFile(`${cwd}/resource.txt`, 'ACP_RESOURCE_OK\n');
const entry = flag('--bin') ? resolve(value('--bin')) : resolve(root, 'scripts/tests/acp-stdio.mjs');
const command = entry.endsWith('.js') || entry.endsWith('.mjs') ? process.execPath : entry;
const childArgs = entry === command ? ['acp'] : [entry, ...(flag('--bin') ? ['acp'] : [])];
const child = spawn(command, childArgs, { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
const result = { cwd, command: [command, ...childArgs], steps: [], updates: [], requestsFromAgent: [], stderr: '', cleanup: {}, sessions: [] };
const pending = new Map(); let counter = 0; let protocolError; let exitInfo;
const exited = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; for (const waiter of pending.values()) waiter.reject(new Error('ACP process exited')); pending.clear(); resolve(exitInfo); }));
child.stderr.on('data', bytes => { result.stderr = (result.stderr + bytes.toString()).slice(-12000); });
function send(message) { child.stdin.write(JSON.stringify(message) + '\n'); }
createInterface({ input: child.stdout }).on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { protocolError = new Error('Non-JSON stdout'); return; }
  if ('method' in message) {
    if (message.method === 'session/update') {
      const parsed = schema.zSessionNotification.safeParse(message.params);
      if (!parsed.success) protocolError = new Error(`Invalid session/update: ${parsed.error.message}`);
      result.updates.push(message.params);
    } else if ('id' in message) {
      result.requestsFromAgent.push({ method: message.method, params: message.params });
      if (message.method === 'session/request_permission') {
        const chosen = message.params.options.find(option => option.kind === 'allow_once');
        send({ jsonrpc: '2.0', id: message.id, result: { outcome: chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' } } });
      } else if (message.method === 'elicitation/create') {
        const content = {};
        for (const [key, property] of Object.entries(message.params.requestedSchema.properties ?? {})) {
          if (key.endsWith('_other')) continue;
          content[key] = property.type === 'array' ? [property.items?.anyOf?.[0]?.const ?? property.items?.enum?.[0] ?? 'fixture'] : property.oneOf?.[0]?.const ?? property.enum?.[0] ?? 'fixture';
        }
        send({ jsonrpc: '2.0', id: message.id, result: { action: 'accept', content } });
      } else if (message.method === 'fs/read_text_file') {
        if (message.params.path !== `${cwd}/resource.txt`) send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Only fixture resource is available' } });
        else send({ jsonrpc: '2.0', id: message.id, result: { content: 'ACP_EDITOR_RESOURCE_OK\n' } });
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
function request(method, params, timeout = 180000) {
  const id = ++counter;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, timeout);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    send({ jsonrpc: '2.0', id, method, params });
  });
}
async function step(name, operation) {
  const start = Date.now();
  console.error(`[live-acp] ${name}`);
  try { const data = await operation(); if (protocolError) throw protocolError; result.steps.push({ name, ok: true, ms: Date.now() - start, result: data }); return data; }
  catch (error) { result.steps.push({ name, ok: false, ms: Date.now() - start, error: error.message, code: error.code }); throw error; }
}
const mcp = flag('--mcp') ? [{ name: 'acp-fixture', command: process.execPath, args: [resolve(root, 'scripts/tests/acp-mcp-fixture.mjs')], env: [{ name: 'ZCODE_ACP_MCP_LOG', value: `${cwd}/mcp-log.jsonl` }] }] : [];
let id;
try {
  await step('initialize', () => request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true }, elicitation: { form: {} }, _meta: { zcode: { requestInput: true } } }, clientInfo: { name: 'zcode-live-test', version: '1' } }));
  const created = await step('new', () => request('session/new', { cwd, mcpServers: mcp }));
  id = created.sessionId; result.sessions.push(id);
  assert.ok(created.configOptions?.find(option => option.id === 'model'));
  const model = created.configOptions.find(option => option.id === 'model');
  const requiredModel = `${encodeURIComponent('account:bigmodel-start-plan')}/${encodeURIComponent('GLM-5.3-Flash')}`;
  assert.ok(model.options.some(option => option.value === requiredModel), 'Required Start Plan GLM-5.3-Flash model is not available');
  const configured = await step('model:start-plan-glm', () => request('session/set_config_option', { sessionId: id, configId: 'model', value: requiredModel }));
  const effort = configured.configOptions.find(option => option.id === 'reasoning_effort');
  assert.ok(effort?.options.some(option => option.value === 'low'), 'Required low reasoning effort is not available');
  await step('effort:low', () => request('session/set_config_option', { sessionId: id, configId: 'reasoning_effort', value: 'low' }));
  for (const mode of ['plan', 'build', 'edit', 'guarded']) await step(`mode:${mode}`, async () => {
    const response = await request('session/set_config_option', { sessionId: id, configId: 'mode', value: mode });
    assert.equal(response.configOptions.find(option => option.id === 'mode').currentValue, mode); return response;
  });
  await step('list:fixture', async () => { const response = await request('session/list', { cwd }); assert.ok(response.sessions.some(session => session.sessionId === id)); return response; });
  if (flag('--exercise')) {
    await step('prompt:resource', async () => {
      const start = result.updates.length;
      const response = await request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: 'Read the resource content included below. Reply with its exact marker only; do not call tools.' }, { type: 'resource_link', uri: pathToFileURL(`${cwd}/resource.txt`).href, name: 'resource.txt' }] });
      const text = result.updates.slice(start).filter(item => item.update.sessionUpdate === 'agent_message_chunk').map(item => item.update.content.text ?? '').join('');
      assert.equal(response.stopReason, 'end_turn'); assert.match(text, /ACP_EDITOR_RESOURCE_OK/); return { ...response, text };
    });
    await step('prompt:question', async () => {
      const start = result.requestsFromAgent.length;
      const response = await request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: 'Protocol integration test: use AskUserQuestion now to ask me exactly one question, choose red or blue. Wait for my choice, then confirm it. Do not choose for me.' }] });
      const questions = result.requestsFromAgent.slice(start).filter(item => item.method === 'elicitation/create');
      assert.ok(questions.length, 'Model did not issue AskUserQuestion; input bridge was not exercised'); return response;
    });
    if (mcp.length) await step('prompt:mcp', async () => {
      const response = await request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: 'Call the audit_echo tool from MCP server acp-fixture, then repeat its response exactly. Do not simulate the tool result.' }] });
      const log = await readFile(`${cwd}/mcp-log.jsonl`, 'utf8'); assert.match(log, /tools\/call/); return response;
    });
    await step('prompt:cancel', async () => {
      const start = result.updates.length;
      const prompt = request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: 'Run a shell command that sleeps for 20 seconds, then report done. This is a cancellation test.' }] });
      // Cancellation is sent promptly after the server has visibly admitted the turn.
      const deadline = Date.now() + 20000;
      while (result.updates.length === start && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: id } });
      const response = await prompt; assert.equal(response.stopReason, 'cancelled'); return response;
    });
    // Fork creates another server runtime. Opt in explicitly when capacity permits.
    if (flag('--fork')) {
      const forked = await step('fork', () => request('_zcode/fork_session', { cwd, sessionId: id, mcpServers: mcp }));
      result.sessions.push(forked.sessionId);
      await step('fork:close-child', () => request('session/close', { sessionId: forked.sessionId }));
      await step('fork:delete-child', () => request('session/delete', { sessionId: forked.sessionId }));
      result.cleanup[forked.sessionId] = 'closed and deleted';
      result.sessions = result.sessions.filter(sessionId => sessionId !== forked.sessionId);
    }
  }
  // Empty server drafts may be non-durable until the first user turn; load checks
  // are performed in-place for control-only runs and after close for model runs.
  if (flag('--exercise')) await step('close', () => request('session/close', { sessionId: id }));
  const beforeLoad = result.updates.length;
  await step('load', () => request('session/load', { cwd, sessionId: id, mcpServers: mcp }));
  if (flag('--exercise')) assert.ok(result.updates.slice(beforeLoad).some(item => item.update.sessionUpdate === 'user_message_chunk'));
  if (flag('--exercise')) await step('close:again', () => request('session/close', { sessionId: id }));
  const beforeResume = result.updates.length;
  await step('resume', () => request('session/resume', { cwd, sessionId: id, mcpServers: mcp }));
  assert.equal(result.updates.slice(beforeResume).some(item => /^(user_message|agent_message|agent_thought)_chunk$/.test(item.update.sessionUpdate)), false);
} catch (error) { result.error = error.message; process.exitCode = 1; }
finally {
  for (const sessionId of [...result.sessions].reverse()) {
    try { await request('session/delete', { sessionId }); result.cleanup[sessionId] = 'deleted'; }
    catch (error) { result.cleanup[sessionId] = error.message; process.exitCode = 1; }
  }
  child.stdin.end();
  const timer = setTimeout(() => { if (!exitInfo) child.kill('SIGTERM'); }, 15000);
  const force = setTimeout(() => { if (!exitInfo) child.kill('SIGKILL'); }, 25000);
  result.exit = await exited;
  clearTimeout(timer); clearTimeout(force);
  // Remove only the project whose root is the unique workspace this driver created.
  try {
    const { ClientCore } = await import('../../packages/server-client/dist/index.js');
    const cleanupCore = new ClientCore();
    try {
      await cleanupCore.connect();
      const { releaseFixtureRuntime } = await import('../validation/release-fixture-runtime.mjs');
      result.cleanup.runtime = await releaseFixtureRuntime(cleanupCore, cwd);
      const projects = await cleanupCore.rpc('project', 'readProjects', { includeDeleted: false });
      const owned = projects.filter(project => (project.roots ?? [project.primaryRoot]).filter(Boolean).some(item => (typeof item === 'string' ? item : item.rootPath) === cwd));
      for (const project of owned) await cleanupCore.rpc('project', 'deleteProject', project.id);
      result.cleanup.projects = owned.map(project => project.id);
    } finally { await cleanupCore.dispose(); }
  } catch (error) { result.cleanup.projectError = error.message; process.exitCode = 1; }
  if (flag('--mcp')) { try { result.mcpLog = (await readFile(`${cwd}/mcp-log.jsonl`, 'utf8')).trim().split('\n').map(JSON.parse); } catch (error) { result.mcpLogError = error.message; } }
  if (protocolError) { result.protocolError = protocolError.message; process.exitCode = 1; }
  if (result.exit.code !== 0) process.exitCode = 1;
  if (flag('--output')) { const path = resolve(value('--output')); await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(result, null, 2) + '\n'); console.log(JSON.stringify({ output: path, cwd, steps: result.steps.map(({ name, ok }) => ({ name, ok })), error: result.error, exit: result.exit })); }
  else console.log(JSON.stringify(result, null, 2));
}
