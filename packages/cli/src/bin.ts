#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { ClientCore, CLIENT_VERSION as VERSION, type Mode, type ModelSelection } from '@zcode-cli/server-client';
const HELP = `z-cli ${VERSION} — zcode server 终端客户端

用法：
  z-cli [tui] [选项]           打开 TUI
  z-cli acp [选项]             ACP v1 stdio agent
  z-cli doctor                 检查 server 连接、协议及模型
  z-cli version                显示版本

选项：
  -C, --cwd <目录>             TUI 工作目录（ACP 以请求 cwd 为准）
  --resume <sessionId>         恢复 TUI 会话
  --model <providerId/modelId> 初始模型
  --effort <档位>              初始推理档位
  --mode <模式>               guarded（默认）、plan、build、edit、yolo
  --data-dir <目录>            server 数据基目录，内部为 .zcode/server
  --locale <语言>             zh-CN 或 en-US
  --theme <主题>              auto、dark、light
  -h, --help                  显示帮助
  -V, --version               显示版本

TUI 用 /help 查看命令；/resume 选择会话；Esc 取消当前任务。
ACP 通过 session/configOptions 选择模型、模式和推理档位；模型凭据由 server 管理。`;
async function main(): Promise<number> {
  const {values,positionals} = parseArgs({allowPositionals:true,strict:true,options:{
    help:{type:'boolean',short:'h'},version:{type:'boolean',short:'V'},cwd:{type:'string',short:'C'},
    resume:{type:'string'},model:{type:'string'},effort:{type:'string'},mode:{type:'string'},
    'data-dir':{type:'string'},locale:{type:'string'},theme:{type:'string'},
  }});
  if(values.version || positionals[0]==='version') { console.log(`z-cli ${VERSION}`);return 0; }
  if(values.help || positionals[0]==='help') {console.log(HELP);return 0;}
  const command = positionals[0] ?? 'tui';
  if(positionals.length>1) throw new Error('Unexpected positional arguments');
  if(!['tui','acp','doctor'].includes(command)) throw new Error(`未知命令：${command}；使用 --help`);
  const mode = values.mode as Mode | undefined;
  if(mode && !['guarded','plan','build','edit','yolo'].includes(mode)) throw new Error('Invalid --mode');
  let model: ModelSelection | undefined;
  if(values.model) {
    const slash=values.model.indexOf('/');
    if(slash<1 || slash===values.model.length-1) throw new Error('--model requires providerId/modelId');
    model={providerId:values.model.slice(0,slash),modelId:values.model.slice(slash+1),...(values.effort?{options:{reasoningLevel:values.effort}}:{})};
  } else if(values.effort) {
    const probe=new ClientCore({dataDir:values['data-dir']});
    try { const {effectiveSelection}=await probe.models();if(!effectiveSelection)throw new Error('Server has no default model');model={...effectiveSelection,options:{reasoningLevel:values.effort}}; }
    finally {await probe.dispose();}
  }
  const options={mode,model,dataDir:values['data-dir']};
  if(command==='doctor') {
    const core=new ClientCore(options);
    try {await core.connect();const registry=await core.models();console.log(JSON.stringify({client:VERSION,server:core.serverInfo?.version,wireProtocol:core.hello?.protocolVersion,ready:true,models:registry.models.map(m=>({providerId:m.providerId,modelId:m.modelId,reasoningLevels:m.reasoningLevels})),selectionIssue:registry.selectionIssue},null,2));}
    finally {await core.dispose();} return 0;
  }
  if(command==='acp') {
    if(values.cwd || values.resume || values.locale || values.theme) throw new Error('TUI-only options cannot be used with acp');
    const {runAcpAgent}=await import('@zcode-cli/acp');await runAcpAgent(options);return 0;
  }
  if(!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('TUI requires a terminal; use z-cli acp for stdio integration');
  if(values.locale && !['zh-CN','en-US'].includes(values.locale)) throw new Error('Invalid --locale');
  if(values.theme && !['auto','dark','light'].includes(values.theme)) throw new Error('Invalid --theme');
  const {runTui}=await import('@zcode-cli/tui');
  return await runTui(resolve(values.cwd ?? process.cwd()),values.resume,{...options,locale:values.locale as any,theme:values.theme as any});
}
main().then(code=>{process.exitCode=code;}).catch(error=>{console.error(`z-cli: ${error instanceof Error?error.message:String(error)}`);process.exitCode=1;});
