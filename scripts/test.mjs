import {execFileSync} from 'node:child_process';
for(const file of ['tests/session.test.mjs','packages/tui/tests/host.test.mjs','scripts/tests/acp.test.mjs','scripts/tests/launcher.test.mjs']) execFileSync(process.execPath,[file],{stdio:'inherit'});

const patch='packages/tui/patches/official-tui-host.patch';
execFileSync('git',['apply','--check',patch]);
execFileSync('git',['apply',patch]);
try {execFileSync(process.execPath,['packages/tui/tests/vendor-patch.test.mjs'],{stdio:'inherit'});}
finally{execFileSync('git',['apply','--reverse',patch]);}
