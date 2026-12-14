import { performance } from 'node:perf_hooks';
import { FrameToEventMapper } from '../../packages/tui/dist/events-map.js';

const rowCount = 5000;
const rowText = 'x'.repeat(1024);
const rows = Array.from({ length: rowCount }, (_, index) => ({ rowId: index + 1, turnId: `turn-${index}`, kind: 'assistantText', text: rowText,
  state: 'streaming', createdAt: index, createdAtSeq: index }));
const initial = { sessionId: 'synthetic-session', logEpoch: 'synthetic', seq: 1, revision: 1,
  config: { provider: 'synthetic', model: 'synthetic', thought: 'low' }, rows: { window: rows }, control: {}, pendingInteractions: [], backgroundWorks: [], queue: { items: [] } };
const mapper = new FrameToEventMapper();
mapper.mapSnapshot(initial, () => {});
const samples = [];
let current = rows.at(-1);
for (let index = 0; index < 100; index++) {
  const next = { ...current, text: `${current.text}x` };
  const snapshot = { ...initial, seq: index + 2, rows: { window: [...rows.slice(0, -1), next] } };
  const start = performance.now();
  mapper.mapSnapshot(snapshot, () => {}, false, [next], [], [{ rowId: next.rowId, path: 'text', append: 'x' }]);
  samples.push(performance.now() - start);
  current = next;
}
samples.sort((a, b) => a - b);
const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
process.stdout.write(JSON.stringify({ synthetic: true, rows: rowCount, rowBytes: rowText.length, updates: samples.length,
  p50Ms: Number(samples[Math.floor(samples.length / 2)].toFixed(3)), p95Ms: Number(p95.toFixed(3)), rssMiB: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1)) }) + '\n');
