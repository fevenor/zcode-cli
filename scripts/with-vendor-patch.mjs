import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

// 先完整试贴，避免上游版本偏移时留下部分变更。构建与测试共用同一份补丁。
export function withVendorPatch(run) {
  const patches = ['packages/tui/patches/official-tui-host.patch', 'packages/tui/patches/official-protocol.patch'];
  const apply = (patch, ...flags) => execFileSync('patch', [
    '--silent', '--batch', '--fuzz=0', '--no-backup-if-mismatch', '-p1', '-i', patch, ...flags,
  ], { cwd: root, stdio: 'inherit' });
  for (const patch of patches) apply(patch, '--forward', '--dry-run');
  const applied = [];
  try {
    for (const patch of patches) {
      apply(patch, '--forward');
      applied.push(patch);
    }
    return run();
  } finally {
    for (const patch of applied.reverse()) apply(patch, '--reverse');
  }
}
