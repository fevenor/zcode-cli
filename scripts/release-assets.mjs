import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, cp, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { releaseVersion } from './release-version.mjs';

const version = await releaseVersion();
const architectures = { x64: { name: 'x86_64', machine: 62 }, arm64: { name: 'aarch64', machine: 183 } };
const base = arch => `z-cli-v${version}-linux-${architectures[arch].name}`;
const digest = data => createHash('sha256').update(data).digest('hex');
function verify(info, bytes, arch) {
  assert.equal(info.version, version); assert.equal(info.platform, 'linux'); assert.equal(info.arch, arch);
  assert.equal(info.bytes, bytes.length); assert.equal(info.sha256, digest(bytes));
  assert.equal(bytes.toString('hex', 0, 4), '7f454c46'); assert.equal(bytes[4], 2); assert.equal(bytes[5], 1);
  assert.equal(bytes.readUInt16LE(18), architectures[arch].machine);
}
const [command, path = 'dist/release'] = process.argv.slice(2);
const out = resolve(path);
if (command === 'stage') {
  assert.ok(architectures[process.arch], 'Unsupported build architecture');
  const info = JSON.parse(await readFile('dist/build-info.json', 'utf8')), bytes = await readFile('dist/z-cli');
  verify(info, bytes, process.arch);
  await mkdir(out, { recursive: true });
  await cp('dist/z-cli', join(out, base(process.arch)));
  await cp('dist/build-info.json', join(out, `${base(process.arch)}.build-info.json`));
} else if (command === 'verify') {
  const expected = Object.keys(architectures).flatMap(arch => [base(arch), `${base(arch)}.build-info.json`]);
  assert.deepEqual((await readdir(out)).filter(name => name !== 'SHA256SUMS').sort(), expected.sort(), 'Both architectures and their metadata are required');
  const sums = [];
  for (const arch of Object.keys(architectures)) {
    const name = base(arch), bytes = await readFile(join(out, name)), metadata = await readFile(join(out, `${name}.build-info.json`));
    verify(JSON.parse(metadata), bytes, arch);
    sums.push(`${digest(bytes)}  ${name}`, `${digest(metadata)}  ${name}.build-info.json`);
  }
  await writeFile(join(out, 'SHA256SUMS'), sums.join('\n') + '\n');
} else throw new Error('Usage: release-assets.mjs stage|verify [directory]');
console.log(`Release assets ${command}: ${out}`);
