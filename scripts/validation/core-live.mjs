import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClientCore } from '../../packages/server-client/dist/index.js';
await mkdir('playground',{recursive:true});
const cwd = await mkdtemp(join(process.cwd(), 'playground/core-live-'));
const core = new ClientCore();
const result = { cwd, checks: [] };
let session;
try {
  await core.connect();
  const registry = await core.models();
  const model = registry.models.find(m => m.providerId === 'account:bigmodel-start-plan' && m.modelId === 'GLM-5.3-Flash');
  assert(model); assert(model.reasoningLevels.includes('low'));
  session = await core.createSession(cwd, { mode: 'guarded', model: { providerId: model.providerId, modelId: model.modelId, options: { reasoningLevel: 'low' } } });
  result.events=[];session.onChange(e=>result.events.push(e.type==='snapshot'?{type:e.type,seq:e.snapshot.seq,revision:e.snapshot.revision,mode:e.snapshot.config.mode}:{type:e.type,error:String(e.error??''),state:e.state}));
  result.wire=[];core.connection.client.getChannel('zcode-agent').listen('onDynamicConversationFrame',session.workspace)(f=>result.wire.push(f));
  assert.equal(session.snapshot.config.mode, 'guarded'); result.checks.push('create guarded');
  await session.setMode('plan'); assert.equal(session.snapshot.config.planEnabled, true);
  await session.setMode('guarded'); assert.equal(session.snapshot.config.mode, 'guarded'); result.checks.push('confirmed modes');
  await session.setModel({ providerId: model.providerId, modelId: model.modelId, options: { reasoningLevel: 'high' } });
  assert.equal(session.snapshot.config.thought, 'high');
  await session.setModel({ providerId: model.providerId, modelId: model.modelId, options: { reasoningLevel: 'low' } }); result.checks.push('confirmed effort');
  const upload = await session.upload({data: Buffer.from('Attachment fixture'),mime:'text/plain',fileName:'fixture.txt'});
  assert(upload.ref); result.checks.push('attachment transaction');
  assert.equal((await session.history()).length, 0);
  const sessions = await core.listSessions(cwd); assert(sessions.some(s=>s.sessionId === session.id)); result.checks.push('list and empty history');
  if (process.argv.includes('--prompt')) {
    const turn = await session.submit({ text: '这是客户端重构协议测试。不要读写文件，不调用工具。只回复 REFACTOR-OK。' });
    assert.equal(turn.status,'completed'); assert.match(turn.text,/REFACTOR-OK/); result.checks.push('prompt completion and text');
    const rows = await session.history(); assert(rows.some(r=>r.kind==='userInput')); assert(rows.some(r=>r.kind==='assistantText')); result.checks.push('full history');
  }
  result.sessionId=session.id;
} catch(error) { result.error=String(error.stack??error);process.exitCode=1; }
finally {
  if (session) { result.finalConfig=session.snapshot.config; await session.cancel().catch(()=>{}); await session.close().catch(()=>{}); }
  const {releaseFixtureRuntime}=await import('./release-fixture-runtime.mjs');
  result.cleanup=await releaseFixtureRuntime(core,cwd).catch(error=>({error:error.message}));
  const workspace=await core.workspace(cwd).catch(()=>undefined);
  if(workspace?.projectId) await core.rpc('project','deleteProject',workspace.projectId).catch(()=>{});
  await core.dispose();
  await writeFile('tmp/validation/core-live.json',JSON.stringify(result,null,2));
  console.log(JSON.stringify({...result,wire:undefined,events:undefined},null,2));
}
