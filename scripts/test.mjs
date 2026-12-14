import { withVendorPatch } from './with-vendor-patch.mjs';
import {execFileSync} from 'node:child_process';
for(const file of ['tests/session.test.mjs','packages/tui/tests/host.test.mjs','scripts/tests/acp.test.mjs','scripts/tests/launcher.test.mjs','scripts/tests/protocol-compat.test.mjs']) execFileSync(process.execPath,[file],{stdio:'inherit'});

withVendorPatch(() => execFileSync(process.execPath, ["packages/tui/tests/vendor-patch.test.mjs"], { stdio: "inherit" }));
