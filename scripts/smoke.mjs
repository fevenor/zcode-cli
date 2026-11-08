import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, rm, readdir, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { releaseVersion } from './release-version.mjs';

const binary = resolve(process.argv[2] ?? 'dist/z-cli');
const version = await releaseVersion();
await mkdir('tmp', { recursive: true });
const cache = await mkdtemp(resolve('tmp/smoke-cache-'));
const env = { ...process.env, ZCLI_CACHE: cache };
try {
  assert.equal(execFileSync(binary, ['--version'], { encoding: 'utf8', env, timeout: 30000 }).trim(), `z-cli ${version}`);
  const [hash] = (await readdir(cache)).filter(name => /^[a-f0-9]{64}$/.test(name));
  assert.ok(hash);
  const payload = join(cache, hash), ready = await stat(join(payload, '.ready'));
  assert.match(execFileSync(binary, ['acp', '--help'], { encoding: 'utf8', env, timeout: 15000 }), /ACP/);
  assert.equal((await stat(join(payload, '.ready'))).ino, ready.ino, 'second launch reuses the extraction');
  execFileSync(join(payload, 'node'), ['--experimental-import-meta-resolve', resolve('scripts/tests/distribution.mjs'), join(payload, 'app')], { stdio: 'inherit', env, timeout: 30000 });
  // Probe the shipped ACP transport without connecting to any server or model.
  const child = spawn(binary, ['acp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  let stderr = ''; child.stderr.on('data', data => { stderr += data; });
  let timer;
  try {
    const response = Promise.race([
      once(lines, 'line').then(([line]) => JSON.parse(line)),
      exited.then(() => { throw new Error(`ACP exited before replying: ${stderr}`); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('ACP smoke timed out')), 15000); }),
    ]);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/list', params: {} }) + '\n');
    const frame = await response;
    assert.equal(frame.id, 1); assert.equal(frame.error?.code, -32600);
    child.stdin.end();
    assert.deepEqual(await Promise.race([exited, new Promise((_, reject) => { clearTimeout(timer); timer = setTimeout(() => reject(new Error('ACP did not exit on EOF')), 15000); })]), [0, null]);
  } finally {
    clearTimeout(timer); lines.close();
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited; }
  }
  console.log('ELF extraction/reuse, version/help, native TUI and ACP stdio smoke passed');
} finally { await rm(cache, { recursive: true, force: true }); }
