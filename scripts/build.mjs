import { withVendorPatch } from './with-vendor-patch.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const run=(bin,args)=>execFileSync(bin,args,{cwd:root,stdio:'inherit'});
withVendorPatch(() => run("pnpm", ["--workspace-concurrency=2", "-r", "run", "build"]));
run(process.execPath,['scripts/build-dist.mjs']);
