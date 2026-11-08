import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const run=(bin,args)=>execFileSync(bin,args,{cwd:root,stdio:'inherit'});
const patch='packages/tui/patches/official-tui-host.patch';
run('git',['apply','--check',patch]);
run('git',['apply',patch]);
try {run('pnpm',['--workspace-concurrency=2','-r','run','build']);}
finally {run('git',['apply','--reverse',patch]);}
run(process.execPath,['scripts/build-dist.mjs']);
