// 使用解包所得的 Node 检查产物，构建目录即使仍可访问也不能用作依赖来源。
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { readdir, readlink, realpath } from 'node:fs/promises';
const root = await realpath(process.argv[2]);
const app = pathToFileURL(resolve(root, 'package.json')).href;
for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
  if (!entry.isSymbolicLink()) continue;
  const link = resolve(entry.parentPath, entry.name);
  assert.ok(!isAbsolute(await readlink(link)), '依赖链接必须为相对路径 ' + relative(root, link));
  const target = relative(root, await realpath(link));
  assert.ok(target !== '..' && !target.startsWith('..' + sep), '依赖链接必须指向包内 ' + relative(root, link));
}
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
