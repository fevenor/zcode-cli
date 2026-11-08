// Run with the extracted Node, resolving exclusively from the shipped app.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const app = pathToFileURL(resolve(process.argv[2], 'package.json')).href;
const locate = name => import.meta.resolve(name, app);
const load = name => import(locate(name));
assert.equal(typeof (await load('@zcode-cli/acp')).runAcpAgent, 'function');
assert.equal(typeof (await load('@zcode-cli/tui')).runTui, 'function');
const viewPath = import.meta.resolve('@zcode/tui', locate('@zcode-cli/tui'));
assert.equal(typeof (await import(viewPath)).runTui, 'function');
const { createTestRenderer } = await import(import.meta.resolve('@mbears/opentui-core/testing', viewPath));
const { TextRenderable } = await import(import.meta.resolve('@mbears/opentui-core', viewPath));
const setup = await createTestRenderer({ width: 40, height: 10 });
try {
  setup.renderer.root.add(new TextRenderable(setup.renderer, { content: 'z-cli native renderer OK' }));
  await setup.renderOnce();
  assert.match(setup.captureCharFrame(), /z-cli native renderer OK/);
} finally { setup.renderer.destroy(); }
console.log('Bundled ACP imports and native TUI render passed');
