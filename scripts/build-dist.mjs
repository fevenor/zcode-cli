// Copy the installed production dependency graph; no resolver/network/install is run.
import {cp,realpath,readFile,mkdir,rm,symlink,copyFile,chmod,access} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join,dirname,basename,relative} from 'node:path';
import {createHash} from 'node:crypto';
const root=fileURLToPath(new URL('../',import.meta.url));const out=join(root,'dist'),app=join(out,'app');
await mkdir(out,{recursive:true});await rm(app,{recursive:true,force:true});await mkdir(app,{recursive:true});
const visited=new Map();
async function locate(from,name){for(let dir=from;;dir=dirname(dir)){const candidate=join(dir,'node_modules',name);try{return await realpath(candidate);}catch{}if(dirname(dir)===dir)break;}throw new Error(`Missing installed production dependency ${name} from ${from}`);}
async function copyPackage(source,target){
 const manifest=JSON.parse(await readFile(join(source,'package.json'),'utf8'));visited.set(source,target);
 await cp(source,target,{recursive:true,dereference:false,filter:p=>{const rel=relative(source,p);const first=rel.split('/')[0];return !['node_modules','.git','tests','test','tmp','scripts'].includes(first)&&!p.endsWith('.map')&&!p.endsWith('.tsbuildinfo');}});
 for(const [name,optional] of [...Object.keys(manifest.dependencies??{}).map(n=>[n,false]),...Object.keys(manifest.optionalDependencies??{}).map(n=>[n,true]),...Object.keys(manifest.peerDependencies??{}).map(n=>[n,true])]){
  let dependency;try{dependency=await locate(source,name);}catch(error){if(optional)continue;throw error;}
  let dest=visited.get(dependency);if(!dest){dest=join(app,'node_modules/.store',createHash('sha256').update(dependency).digest('hex').slice(0,16),basename(dependency));visited.set(dependency,dest);await copyPackage(dependency,dest);}
  const link=join(target,'node_modules',name);await mkdir(dirname(link),{recursive:true});try{await symlink(relative(dirname(link),dest),link);}catch(error){if(error.code!=='EEXIST')throw error;}
 }
}
await copyPackage(join(root,'packages/cli'),app);
for(const name of ['NOTICE.md','LICENSE'])await copyFile(join(root,name),join(app,name));
await copyFile(join(root,'packages/cli/src/launcher/z-cli'),join(out,'z-cli-node'));await chmod(join(out,'z-cli-node'),0o755);
console.log(`Node distribution ready (${visited.size} packages): dist/app, dist/z-cli-node`);
