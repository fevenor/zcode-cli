import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifests = ['package.json', ...['server-client', 'cli', 'tui', 'acp'].map(name => `packages/${name}/package.json`)];
// Release tags deliberately exclude SemVer build metadata.
function validate(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?$/.test(version)) {
    throw new Error('Expected a SemVer release version, e.g. 0.2.1 or 0.3.0-rc.1');
  }
}
export async function releaseVersion() {
  const packages = await Promise.all(manifests.map(async name => JSON.parse(await readFile(resolve(root, name), 'utf8'))));
  const version = packages[0].version;
  validate(version);
  if (packages.some(pkg => pkg.version !== version)) throw new Error('Package versions differ; run pnpm version:set <version>');
  return version;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, version] = process.argv.slice(2);
  if (command === 'set' && version) {
    validate(version);
    for (const name of manifests) {
      const path = resolve(root, name), pkg = JSON.parse(await readFile(path, 'utf8'));
      pkg.version = version;
      await writeFile(path, JSON.stringify(pkg, null, 2) + '\n');
    }
    console.log(`Version set to ${version}; rebuild before packaging.`);
  } else if (command === 'check' && !version) {
    const current = await releaseVersion(), tag = `v${current}`;
    if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== tag) throw new Error(`Release tag must be ${tag}`);
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `version=${current}\ntag=${tag}\nprerelease=${current.includes('-')}\n`);
    console.log(tag);
  } else throw new Error('Usage: release-version.mjs check | set <version>');
}
