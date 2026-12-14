import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ClientSession, effectiveMode } from '../packages/server-client/dist/index.js';
const seed = JSON.parse(await readFile(new URL('./fixtures/snapshot.json', import.meta.url)));
const tick = () => new Promise(resolve=>setImmediate(resolve));
function fixture() {
  let session, seq=0, ordinal=0, subscription=0;
  const commands=[];
  const core = { forget(){}, async rpc(channel, method) {
    if(method==='subscribeConversationV4') {
      subscription++;seq=0;ordinal=0;
      // Synchronous push BEFORE subscribe ACK is the important race.
      send({kind:'snapshot',snapshot:structuredClone(seed)});
      return {ack:{subscriptionId:`sub-${subscription}`,mode:'snapshot',logEpoch:'epoch-a'}};
    }
    if(method==='conversationRowsRangeV4') return {rows:session.rows,atSeq:seq,atRevision:0,atLogEpoch:'epoch-a',hasMore:false};
    return {};
  }, async sendCommand(workspace,id,type,payload,options) {
    commands.push({type,payload,options});
    if(type==='sendText') {
      const commandId=options.commandId;
      // Terminal state and both separate response rows arrive before send ACK.
      delta([{op:'row.appended',row:row(1,'turnHeader',{origin:'userInput',state:'completedSuccess',startedAt:0,sourceCommandId:commandId})},
        {op:'row.appended',row:row(2,'userInput',{text:'test',origin:'realUser',sourceCommandId:commandId})},
        {op:'row.appended',row:row(3,'assistantText',{text:'first',state:'complete'})},
        {op:'row.appended',row:row(4,'assistantText',{text:'second',state:'complete'})}]);
      return {status:'accepted',result:{type:'inputAccepted',inputId:commandId}};
    }
    return {status:'accepted',revisionAtDecision:session.snapshot.revision};
  }};
  function row(rowId,kind,fields) { return {rowId,kind,turnId:'turn-a',createdAt:0,createdAtSeq:rowId,...fields}; }
  function send(payload,overrides={}) {
    const frame={topic:'conversation/session-a',subscriptionId:`sub-${subscription}`,fromSeq:payload.kind==='snapshot'?0:seq,toSeq:payload.kind==='snapshot'?0:++seq,sentAt:0,payload,...overrides};
    session.receive({wireVersion:3,kind:'complete',deliveryKind:payload.kind==='snapshot'?'initial':'online',logicalFrameId:`f-${++ordinal}`,logicalFrameOrdinal:ordinal,topic:frame.topic,subscriptionId:frame.subscriptionId,frame});
  }
  function delta(deltas, overrides) {send({kind:'deltas',deltas},overrides);}
  session=new ClientSession(core,{workspacePath:'/tmp/fixture',workspaceIdentity:'fixture'},'session-a',false);
  return {session,core,send,delta,row,commands};
}

test('subscribe cannot lose initial frame delivered before ACK',async()=>{
  const f=fixture();await f.session.attach();assert.equal(f.session.snapshot.sessionId,'session-a');assert.equal(f.session.snapshot.seq,0);
});
test('complete logical frame schema rejects wrong topic; other subscriptions are ignored',async()=>{
  const f=fixture();await f.session.attach();
  f.delta([{op:'state.updated',patch:{revision:42}}],{subscriptionId:'foreign'});
  assert.equal(f.session.snapshot.revision,0);
});
test('row append/delta/upsert/removal and whole-key state replacement',async()=>{
  const f=fixture();await f.session.attach();
  f.delta([{op:'row.appended',row:f.row(1,'assistantText',{text:'你',state:'streaming'})}]);
  f.delta([{op:'row.delta',rowId:1,path:'text',append:'好🙂'}]);
  assert.equal(f.session.rows[0].text,'你好🙂');
  f.delta([{op:'row.upserted',row:f.row(1,'assistantText',{text:'你好🙂',state:'complete'})}]);
  assert.equal(f.session.rows[0].state,'complete');
  f.delta([{op:'row.removed',fromRowId:1}]);assert.equal(f.session.rows.length,0);
});
test('快照增量只提供变更行和实际追加的文本', async () => {
  const f = fixture(); await f.session.attach();
  const changes = []; f.session.onChange(change => { if (change.type === 'snapshot') changes.push(change); }, false);
  f.delta([{ op: 'row.appended', row: f.row(1, 'assistantText', { text: '', state: 'streaming' }) }]);
  const row = f.session.rows[0];
  f.delta([{ op: 'row.delta', rowId: 1, path: 'text', append: 'incremental' }]);
  assert.equal(f.session.rows[0].text, 'incremental');
  assert.equal(changes.at(-1).changedRows.length, 1);
  assert.equal(changes.at(-1).changedRows[0], f.session.rows[0]);
  assert.deepEqual(changes.at(-1).rowAppends, [{ rowId: 1, path: 'text', append: 'incremental' }]);
  assert.equal(row.text, '', 'previous snapshots stay immutable');
  f.delta([{ op: 'row.removed', fromRowId: 1 }]);
  assert.deepEqual(changes.at(-1).removedRowIds, [1]);
});
test('同一帧新增多行时保留各行索引', async () => {
  const f = fixture(); await f.session.attach();
  let observed;
  f.session.onChange(change => { if (change.type === 'snapshot') observed = change; }, false);
  f.delta([1, 2, 3].map(id => ({ op: 'row.appended', row: f.row(id, 'assistantText', { text: `row-${id}`, state: 'complete' }) })));
  assert.deepEqual(observed.changedRows.map(row => row.rowId), [1, 2, 3]);
  assert.deepEqual(f.session.rows.map(row => row.text), ['row-1', 'row-2', 'row-3']);
});
test('同帧新增或替换整行时不把局部追加误作完整后缀', async () => {
  const f = fixture(); await f.session.attach();
  let change;
  f.session.onChange(next => { change = next; }, false);
  f.delta([{ op: 'row.appended', row: f.row(1, 'assistantText', { text: '甲', state: 'streaming' }) },
    { op: 'row.delta', rowId: 1, path: 'text', append: '乙' }]);
  assert.deepEqual(change.rowAppends, []);
  assert.equal(change.changedRows[0].text, '甲乙');
  f.delta([{ op: 'row.delta', rowId: 1, path: 'text', append: '丙' },
    { op: 'row.upserted', row: f.row(1, 'assistantText', { text: '甲乙丙丁', state: 'complete' }) }]);
  assert.deepEqual(change.rowAppends, []);
  assert.equal(change.changedRows[0].text, '甲乙丙丁');
});
test('翻页时遇到不同事件水位、非法游标或日志代次会拒绝拼接', async () => {
  const f = fixture(); await f.session.attach();
  let atSeq = 0;
  f.core.rpc = async () => ({ rows: [f.row(2 - atSeq, 'assistantText', { text: 'a', state: 'complete' })],
    hasMore: atSeq === 0, atLogEpoch: 'epoch-a', atSeq: atSeq++, atRevision: 0 });
  await assert.rejects(f.session.historyPage(undefined, 400), /changed while paging/);
  atSeq = 0;
  await assert.rejects(f.session.historyPages().next(), /changed while paging/);
  atSeq = 0;
  await assert.rejects(f.session.historyPage(2), /Invalid history cursor/);
  f.core.rpc = async () => ({ rows: [], hasMore: false, atLogEpoch: 'epoch-b', atSeq: 0, atRevision: 0 });
  await assert.rejects(f.session.historyPage(), /changed epoch/);
});
test('分批读取历史时从最早记录开始交付并限制每页大小', async () => {
  const f = fixture(); await f.session.attach();
  const rows = Array.from({ length: 453 }, (_, index) => f.row(index + 1, 'assistantText', { text: String(index), state: 'complete' }));
  const limits = [];
  f.core.rpc = async (_channel, method, params) => {
    assert.equal(method, 'conversationRowsRangeV4'); limits.push(params.limit);
    const candidates = rows.filter(row => params.beforeRowId === undefined || row.rowId < params.beforeRowId);
    return { rows: candidates.slice(-params.limit), hasMore: candidates.length > params.limit, atLogEpoch: 'epoch-a', atSeq: 0, atRevision: 0 };
  };
  const pages = [];
  for await (const page of f.session.historyPages(64)) pages.push(page);
  assert.deepEqual(pages.flat().map(row => row.rowId), rows.map(row => row.rowId));
  assert.ok(pages.every(page => page.length <= 64));
  assert.ok(limits.every(limit => limit === 64));
  assert.equal(limits.length, 2 * pages.length - 1);
});
test('交互连接断开后忽略迟到的答案或错误，服务端保留待回答的问题', async () => {
  for (const failed of [false, true]) {
    const f = fixture(); await f.session.attach();
    const connection = new AbortController();
    let finish, interactionSignal;
    const response = new Promise(resolve => { finish = resolve; });
    f.core.sendCommand = async (_workspace, _id, type, _payload, { commandId }) => {
      f.commands.push(type);
      f.session.state.control.activeWorks = [{ sourceCommandId: commandId, foregroundExecutionId: 'own' }];
      f.session.state.pendingInteractions = [{ interactionId: 'input', kind: 'userInput', payload: {}, anchorRowId: null }];
      return { status: 'accepted', result: { inputId: commandId } };
    };
    const pending = f.session.submit({ text: '测试' }, {
      interactionSignal: connection.signal,
      onInteraction: async (_question, signal) => {
        interactionSignal = signal;
        await response;
        if (failed) throw new Error('编辑器已断开');
        return { freeText: '延迟返回的答案' };
      },
    });
    await tick();
    assert.equal(interactionSignal.aborted, false);
    connection.abort(); finish(); await tick();
    assert.equal(interactionSignal.aborted, true);
    assert.equal(f.session.snapshot.pendingInteractions.length, 1);
    assert.deepEqual(f.commands, ['sendText']);
    const detached = assert.rejects(pending, /detached/);
    await f.session.detach(); await detached;
    assert.equal(f.session.listeners.size, 0);
  }
});
test('直接取消排队输入只删除自己的条目并解除等待', async () => {
  const f = fixture(); await f.session.attach();
  f.session.state.control = { ...f.session.state.control, canStop: true, activeWorks: [{ sourceCommandId: 'command-other', foregroundExecutionId: 'foreground-other' }] };
  f.session.state.queue.items = [{ sourceCommandId: 'input-own', queueItemId: 'queue-own' }, { sourceCommandId: 'command-other', queueItemId: 'queue-other' }];
  f.core.sendCommand = async (_workspace, _id, type, payload) => {
    f.commands.push({ type, payload });
    if (type === 'sendText') return { status: 'accepted', result: { inputId: 'input-own', delivery: 'queue' } };
    if (type === 'deleteQueueItem') f.session.state.queue.items = f.session.state.queue.items.filter(item => item.queueItemId !== payload.queueItemId);
    return { status: 'accepted' };
  };
  const pending = f.session.submit({ text: 'test', delivery: 'queue' });
  await Promise.all([f.session.cancel(), f.session.cancel()]);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(f.session.listeners.size, 0);
  assert.equal(f.session.hasPendingOperation, false);
  assert.deepEqual(f.commands.map(command => command.type), ['sendText', 'deleteQueueItem']);
  assert.deepEqual(f.commands[1].payload, { queueItemId: 'queue-own' });
  assert.equal(f.session.state.queue.items[0].queueItemId, 'queue-other');
});
test('删除队列项时版本过期，等任务转入前台后按执行编号取消', async () => {
  const f = fixture(); await f.session.attach();
  f.core.sendCommand = async (_workspace, _id, type, payload, options) => {
    f.commands.push({ type, payload, options });
    if (type === 'sendText') {
      f.session.state.queue.items = [{ sourceCommandId: options.commandId, queueItemId: 'queue-own' }];
      return { status: 'accepted', result: { inputId: 'input-own', delivery: 'queue' } };
    }
    if (type === 'deleteQueueItem') return { status: 'stale', revisionAtDecision: 1 };
    return { status: 'accepted' };
  };
  const pending = f.session.submit({ text: 'test' }); await tick();
  const cancellation = f.session.cancel(); await tick();
  assert.equal(f.commands.at(-1).options.baseRevision, 0);
  f.session.state.queue.items = [];
  f.session.state.control.activeWorks = [{ sourceCommandId: 'command-other', foregroundExecutionId: 'foreground-other' },
    { sourceCommandId: 'input-own', foregroundExecutionId: 'foreground-own' }];
  f.delta([{ op: 'state.updated', patch: { revision: 1 } }]);
  await cancellation;
  assert.deepEqual(f.commands.map(c => c.type), ['sendText', 'deleteQueueItem', 'stop']);
  assert.deepEqual(f.commands.at(-1).payload, { expectedForegroundExecutionId: 'foreground-own' });
  assert.equal(f.session.hasPendingOperation, true);
  f.delta([{ op: 'row.appended', row: f.row(1, 'turnHeader', { origin: 'userInput', state: 'completedInterrupted', startedAt: 0, sourceCommandId: 'input-own' }) }]);
  assert.equal((await pending).status, 'cancelled');
});
test('取消失败只拒绝当前请求，后续会话仍可使用', async () => {
  const f = fixture(); await f.session.attach();
  const controller = new AbortController();
  f.core.sendCommand = async (_workspace, _id, type, _payload, options) => {
    if (type === 'sendText') {
      f.session.state.control.activeWorks = [{ sourceCommandId: options.commandId, foregroundExecutionId: 'own' }];
      return { status: 'accepted', result: { inputId: 'own' } };
    }
    throw new Error('取消未获确认');
  };
  const pending = f.session.submit({ text: 'test' }, { signal: controller.signal }); await tick();
  controller.abort();
  await assert.rejects(pending, /取消未获确认/);
  await f.session.ready();
  assert.equal(f.session.listeners.size, 0);
});
test('输入在入队确认前取消，收到确认后删除自己的排队项', async () => {
  const f = fixture(); await f.session.attach();
  let markSent, releaseAck;
  const sent = new Promise(resolve => { markSent = resolve; });
  const ackBarrier = new Promise(resolve => { releaseAck = resolve; });
  f.core.sendCommand = async (_workspace, _id, type, payload, options) => {
    f.commands.push({ type, payload, options });
    if (type === 'sendText') {
      markSent(); await ackBarrier;
      f.session.state.queue.items = [{ sourceCommandId: options.commandId, queueItemId: 'queue-own', text: payload.text }];
      return { status: 'accepted', result: { type: 'inputAccepted', inputId: 'input-own', delivery: 'queue' } };
    }
    if (type === 'deleteQueueItem') f.session.state.queue.items = [];
    return { status: 'accepted' };
  };
  const controller = new AbortController();
  const pending = f.session.submit({ text: 'queued prompt' }, { signal: controller.signal });
  await sent; controller.abort(); releaseAck();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(f.session.listeners.size, 0);
  assert.deepEqual(f.commands.map(command => command.type), ['sendText', 'deleteQueueItem']);
  assert.equal(f.commands[1].payload.queueItemId, 'queue-own');
});
test('手动压缩忽略自动压缩和其他客户端的标记，取消时只删除自己的排队项', async () => {
  const f = fixture(); await f.session.attach();
  const controller = new AbortController();
  f.session.state.control.canStop = true;
  f.session.state.control.activeWorks = [{ sourceCommandId: 'other', foregroundExecutionId: 'foreground-other' }];
  const pending = f.session.compact(controller.signal); await tick();
  const { commandId } = f.commands[0].options;
  f.session.state.queue.items = [{ sourceCommandId: commandId, queueItemId: 'queue-compact' }];
  f.delta([{ op: 'row.appended', row: f.row(1, 'timelineMarker', { marker: { type: 'compact', origin: 'auto', status: 'success' } }) },
    { op: 'row.appended', row: f.row(2, 'timelineMarker', { sourceCommandId: 'other', marker: { type: 'compact', origin: 'manual', status: 'success' } }) }]);
  await tick();
  assert.equal(f.session.hasPendingOperation, true);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(f.commands.map(c => c.type), ['compact', 'deleteQueueItem']);
  assert.deepEqual(f.commands[1].payload, { queueItemId: 'queue-compact' });
  assert.equal(f.session.listeners.size, 0);
});
test('手动压缩以本次命令对应的标记收尾', async () => {
  const f = fixture(); await f.session.attach();
  const pending = f.session.compact(); await tick();
  const sourceCommandId = f.commands[0].options.commandId;
  f.delta([{ op: 'row.appended', row: f.row(1, 'timelineMarker', { sourceCommandId, marker: { type: 'compact', origin: 'manual', status: 'success' } }) }]);
  await pending;
  assert.equal(f.session.hasPendingOperation, false);
});
test('terminal arriving before send ACK completes own turn and preserves all response rows',async()=>{
  const f=fixture();await f.session.attach();const result=await f.session.submit({text:'test'});
  assert.equal(result.status,'completed');assert.equal(result.text,'first\nsecond');
});
test('already aborted prompt is never submitted',async()=>{
  const f=fixture();await f.session.attach();await assert.rejects(f.session.submit({text:'test'},{signal:AbortSignal.abort()}),{name:'AbortError'});assert.equal(f.commands.length,0);
});
test('sequence gap resubscribes instead of applying corrupt deltas',async()=>{
  const f=fixture();await f.session.attach();
  f.delta([{op:'state.updated',patch:{revision:88}}],{fromSeq:99,toSeq:100});await tick();
  assert.equal(f.session.snapshot.revision,0);
});
test('plan display preserves independent guarded policy',()=>{
  const s=structuredClone(seed);s.config.planEnabled=true;
  assert.equal(effectiveMode(s),'plan');assert.equal(s.config.mode,'guarded');
});
test('detaching rejects pending maintenance without pretending to cancel server work',async()=>{
  const f=fixture();await f.session.attach();const pending=f.session.compact();await tick();
  await f.session.detach();await assert.rejects(pending,/detached/);
  assert.equal(f.commands.filter(c=>c.type==='stop').length,0);
});
test('failed configuration ACK is not confirmed by an optimistic local state',async()=>{
  const f=fixture();await f.session.attach();
  f.core.sendCommand=async()=>{throw new Error('switchCollaborationMode rejected');};
  await assert.rejects(f.session.setMode('yolo'),/rejected/);assert.equal(effectiveMode(f.session.snapshot),'guarded');
});
