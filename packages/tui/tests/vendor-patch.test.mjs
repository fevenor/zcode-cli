/** Run with the recorded vendor patch applied; never edits upstream files itself. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(packageRoot, '../@zcode/tui/package.json'));
const { build } = require('esbuild');
const directory = await mkdtemp(path.join(packageRoot, '../@zcode/tui/tests/.patch-check-'));
try {
  const output = path.join(directory, 'adapter.mjs');
  await build({ stdin: { contents: [
    'export { createTuiPermissionRequester } from "./packages/@zcode/tui/src/app-permission.ts";',
    'export { applyToolTranscriptEvent } from "./packages/@zcode/tui/src/app-tool-transcript.ts";',
    'export { filterModeOptions } from "./packages/@zcode/tui/src/app-mode-command.ts";',
    'export { submitIdleTurn } from "./packages/@zcode/tui/src/app-submit.ts";',
    'export { createMarkdownSyntaxStyle } from "./packages/@zcode/tui/src/app-markdown-theme.ts";',
    'export { DARK_TUI_THEME } from "./packages/@zcode/tui/src/theme/defaults.ts";',
    'export { highlightShikiCodeLines } from "./packages/@zcode/tui/src/app-shiki-highlighter.ts";',
  ].join('\n'), resolveDir: path.resolve(packageRoot, '../..'), loader: 'ts' }, outfile: output, platform: 'node', format: 'esm', bundle: true, external: ['react', 'react/*', '@mbears/*'], banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' }, logLevel: 'silent' });
  const api = await import(pathToFileURL(output).href);
  let queue = [], status = '';
  const request = api.createTuiPermissionRequester({ setApprovalQueue: update => { queue = typeof update === 'function' ? update(queue) : update; }, setStatus: value => { status = value; } });
  const pending = request({ toolName: 'CreateWorkflow', ruleId: 'z-cli:server-permission', input: { source: 'workflow' } });
  await Promise.resolve();
  assert.equal(queue.length, 1, 'server-origin workflow approval must not bypass the panel');
  queue[0].resolve({ decision: 'deny' }); assert.equal((await pending).decision, 'deny');
  queue = [];
  const question = request({ toolName: 'AskUserQuestion', ruleId: 'z-cli:server-question', input: { questions: [{ question: 'Free text?', header: 'Answer', options: [], multiSelect: false }] } });
  assert.ok(queue[0].questionState, 'server free-text request must use the question panel');
  queue[0].resolve({ decision: 'modify', modifiedInput: { answers: { 'Free text?': 'yes' } } }); await question;
  let messages = [];
  api.applyToolTranscriptEvent({ type: 'tool_call_result', payload: { toolCallId: 'tool', toolName: 'Bash', result: { content: 'stdout content' } } }, { setMessages: update => { messages = update(messages); }, toolNamesById: new Map() });
  assert.equal(messages[0].parts[0].output, 'stdout content');
  assert.ok(api.filterModeOptions('/mode edit').some(mode => mode.id === 'edit'));
  messages = []; let busy;
  await api.submitIdleTurn({
    applyResult: () => {}, applySessionEvent: () => {}, draftAttachments: [],
    options: { serverUserMessages: true, isSessionBusy: () => true, submitPrompt: async () => ({ response: '' }) },
    requestPermission: request, setBusy: value => { busy = value; }, setDraftAttachments: () => {}, setDraftValue: () => {}, setLastError: () => {}, setLiveModelText: () => {},
    setMessages: update => { messages = update(messages); }, setSelection: () => {}, setSlashSelection: () => {}, setStatus: () => {}, setStatusDetails: () => {}, text: 'hello', turnRef: { current: undefined },
  });
  assert.equal(messages.length, 0, 'host-driven ordinary user rows must not get a second local echo');
  assert.equal(busy, true, 'automatic server turn must remain busy after local submission completes');
  const syntaxStyle = api.createMarkdownSyntaxStyle(api.DARK_TUI_THEME);
  assert.ok(syntaxStyle, 'markdown theme creates a native syntax style');
  assert.equal(api.createMarkdownSyntaxStyle(api.DARK_TUI_THEME), syntaxStyle, 'markdown syntax style is reused per theme');
  assert.equal(await api.highlightShikiCodeLines({ filePath: 'large.ts', lines: ['x'.repeat(100_001)], mode: 'dark' }), undefined,
    'oversized source bypasses expensive highlighting and caching');
  console.log('Vendor integration checks passed: server permission, free text question, tool output, edit mode, authoritative user echo, runtime busy state.');
} finally { await rm(directory, { recursive: true, force: true }); }
