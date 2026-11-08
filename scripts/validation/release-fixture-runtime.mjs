import {readlink} from 'node:fs/promises';
/** Only for a caller-created unique test directory, after all its sessions settled. */
export async function releaseFixtureRuntime(core,cwd){
 const workspace=await core.workspace(cwd);
 const runtime=await core.rpc('zcode-agent','getWorkspaceRuntimeIdentity',workspace).catch(error=>{
  if(/not running|unavailable/i.test(error.message))return undefined;throw error;
 });
 if(!runtime)return {state:'already-unloaded'};
 if(!runtime.processId||String(runtime.workspaceKey).includes('shared'))return {state:'shared-runtime-retained'};
 const actual=await readlink(`/proc/${runtime.processId}/cwd`).catch(()=>undefined);
 if(actual!==cwd)return {state:'ownership-not-confirmed'};
 await core.rpc('zcode-agent','disposeWorkspace',workspace);
 return {state:'dedicated-runtime-released',pid:runtime.processId};
}
