import test from 'node:test';
import assert from 'node:assert/strict';
import { v4ConversationRowsRangeResultSchema } from '../../packages/server-client/dist/protocol.mjs';

const row = marker => ({ rowId: 1, turnId: 'turn-1', createdAt: 1, createdAtSeq: 1, kind: 'timelineMarker', marker });

test('新旧服务端的已知时间线行都能读取', () => {
  const markers = [
    { type: 'goalSet', objective: '合成测试' },
    { type: 'worktreeCreated', path: '/tmp/worktree', sha: 'abc123', ref: null, output: '已创建' },
  ];
  for (const marker of markers) {
    const result = v4ConversationRowsRangeResultSchema.parse({
      rows: [row(marker)], atSeq: 1, atRevision: 1, atLogEpoch: 'synthetic', hasMore: false,
    });
    assert.deepEqual(result.rows[0].marker, marker);
  }
});

test('新时间线行的必要字段仍经过校验', () => {
  assert.throws(() => v4ConversationRowsRangeResultSchema.parse({
    rows: [row({ type: 'worktreeCreated', path: '/tmp/worktree' })],
    atSeq: 1, atRevision: 1, atLogEpoch: 'synthetic', hasMore: false,
  }));
});
