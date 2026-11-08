// Only delete project records matching exact directories created by our probes.
import {ClientCore} from '../../packages/server-client/dist/index.js';
import {readFile,readdir,mkdir,writeFile} from 'node:fs/promises';
const core=new ClientCore(),report=[];
const cwd=process.cwd();const owned=new Set(['/tmp/zcode-acp-live-gESRFg']);
for(const file of ['tmp/validation/core-live.json','tmp/audit/2026-11-08/acp-rebuild-live-full.json'])try{owned.add(JSON.parse(await readFile(file,'utf8')).cwd);}catch{}
for(const name of await readdir('playground').catch(()=>[]))if(name.startsWith('acp-live-'))owned.add(`${cwd}/playground/${name}`);
try{
 await core.connect();const projects=await core.rpc('project','readProjects',{});
 for(const path of owned){
  const w=await core.workspace(path).catch(()=>undefined);if(!w)continue;
  const identity=await core.rpc('zcode-agent','getWorkspaceRuntimeIdentity',w).catch(e=>({unavailable:String(e.message)}));
  report.push({cwd:path,identity});
  // The server identity explicitly distinguishes the shared task pool. Only reclaim a
  // dedicated process whose OS cwd equals this unique owned test directory.
  if(identity.processId && !String(identity.workspaceKey).includes('shared')){
    const {readlink}=await import('node:fs/promises');
    const actual=await readlink(`/proc/${identity.processId}/cwd`).catch(()=>null);
    if(actual===path){await core.rpc('zcode-agent','disposeWorkspace',w);report.push({cwd:path,action:'dispose dedicated test workspace',pid:identity.processId});}
  }
  for(const p of projects)if(p.roots?.some(r=>r.rootPath===path)&&!p.deleted){await core.rpc('project','deleteProject',p.id);report.push({cwd:path,action:'soft-delete test project'});}
 }
}finally{await core.dispose();await mkdir('tmp/validation',{recursive:true});await writeFile('tmp/validation/cleanup.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));}
