// A deterministic MCP subprocess used only by the ACP integration driver.
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const log = process.env.ZCODE_ACP_MCP_LOG;
if (log) appendFileSync(log, `${JSON.stringify({ event: 'start', pid: process.pid })}\n`);
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (log) appendFileSync(log, `${JSON.stringify({ method: message.method })}\n`);
  if (message.id === undefined) return;
  let result;
  if (message.method === 'initialize') result = { protocolVersion: message.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'zcode-acp-test', version: '1.0.0' } };
  else if (message.method === 'tools/list') result = { tools: [{ name: 'audit_echo', description: 'Return the fixed ACP_MCP_OK marker for this local protocol test.', inputSchema: { type: 'object', properties: {} } }] };
  else if (message.method === 'tools/call') result = { content: [{ type: 'text', text: 'ACP_MCP_OK' }] };
  else if (message.method === 'ping') result = {};
  else { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Unknown method' } }) + '\n'); return; }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
});
input.on('close', () => { if (log) appendFileSync(log, JSON.stringify({ event: 'eof' }) + '\n'); });
