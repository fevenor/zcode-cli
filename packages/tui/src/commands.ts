import type { TuiSlashCommandSuggestion } from "@zcode/tui";

/** One registry powers completion, help and exact dispatch (aliases included). */
export const SLASH_COMMANDS: readonly TuiSlashCommandSuggestion[] = [
  { name: "help", summary: "命令与快捷键", usage: "/help [command]" },
  { name: "login", summary: "登录服务端账号", usage: "/login [provider|status|cancel]" },
  { name: "logout", summary: "退出服务端账号", usage: "/logout [provider|all]" },
  { name: "compact", summary: "压缩会话上下文", usage: "/compact" },
  { name: "init", summary: "分析仓库并创建或更新 AGENTS.md", usage: "/init [instructions]" },
  { name: "expert", summary: "专家任务能力说明", usage: "/expert" },
  { name: "effort", aliases: ["variant"], summary: "切换当前模型的推理档位", usage: "/effort [level]" },
  { name: "dwf", summary: "查看、停止或恢复动态工作流", usage: "/dwf [list|cancel <id>|resume <id>]" },
  { name: "fork", summary: "从稳定的回复分叉会话", usage: "/fork [rowId]" },
  { name: "locale", aliases: ["language"], summary: "界面语言", usage: "/locale [zh-CN|en-US]" },
  { name: "mcp", summary: "MCP 服务状态", usage: "/mcp [list|status]" },
  { name: "plugins", aliases: ["plugin"], summary: "插件管理", usage: "/plugins [list|enable <id>|disable <id>]" },
  { name: "mode", summary: "权限与协作模式", usage: "/mode [guarded|plan|build|edit|yolo]" },
  { name: "model", summary: "选择提供方与模型", usage: "/model [providerId/modelId]" },
  { name: "new", aliases: ["clear"], summary: "新建会话", usage: "/new" },
  { name: "resume", aliases: ["continue"], summary: "选择已有会话", usage: "/resume [sessionId]" },
  { name: "close", summary: "关闭会话运行实例，保留历史", usage: "/close [sessionId]" },
  { name: "older", summary: "载入更早的会话记录", usage: "/older" },
  { name: "rewind", summary: "恢复所选回复的文件检查点", usage: "/rewind [rowId]" },
  { name: "skill", summary: "查看或加载工作区技能", usage: "/skill [name] [task]" },
  { name: "goal", aliases: ["target"], summary: "设置或管理会话目标", usage: "/goal [objective|status|pause|resume|clear]" },
  { name: "workflow", summary: "创建动态工作流或运行已保存工作流", usage: "/workflow [list|run <name>|task]" },
  { name: "status", summary: "会话、模型、用量与连接状态", usage: "/status" },
  { name: "queue", summary: "管理下一轮输入队列", usage: "/queue [text|list|pause|resume|delete <id>]" },
  { name: "guide", summary: "向当前运行轮追加指导", usage: "/guide <text>" },
  { name: "background", summary: "后台任务与停止", usage: "/background [list|cancel <id>]" },
  { name: "copy", summary: "复制最后一条助手回复", usage: "/copy" },
  { name: "diff", summary: "查看工作区 Git 差异", usage: "/diff" },
  { name: "permissions", summary: "查看当前权限模式", usage: "/permissions [mode]" },
  { name: "diagnostics", summary: "检查连接、会话与终端功能", usage: "/diagnostics" },
  { name: "theme", summary: "界面主题", usage: "/theme [auto|light|dark]" },
  { name: "exit", aliases: ["quit"], summary: "退出终端客户端", usage: "/exit" },
];
const byName = new Map(SLASH_COMMANDS.flatMap(command => [command.name, ...(command.aliases ?? [])].map(name => [name, command] as const)));
export function parseSlash(text: string): { name: string; args: string; known: boolean } | undefined {
  if (text.trim() === "/") return { name: "help", args: "", known: true };
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/u.exec(text.trim());
  if (!match) return;
  const name = match[1].toLowerCase(), command = byName.get(name);
  return { name: command?.name ?? name, args: match[2]?.trim() ?? "", known: Boolean(command) };
}
export function commandHelp(name = ""): string {
  if (name) { const c = byName.get(name.replace(/^\//, "").toLowerCase()); if (!c) throw new Error(`未知命令 /${name}；用 /help 查看命令。`); return `${c.usage}\n${c.summary}`; }
  return SLASH_COMMANDS.map(c => `${c.usage} — ${c.summary}${c.aliases?.length ? ` (${c.aliases.map(a => `/${a}`).join(", ")})` : ""}`).join("\n") + "\n\nEnter 发送；Shift+Enter 换行；↑/↓ 输入历史；@ 文件建议；Esc 停止当前操作/关闭面板；Ctrl+C 清空草稿，空草稿时连按两次退出。忙时输入排队，/guide 向当前轮追加指导。";
}
