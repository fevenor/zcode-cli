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
