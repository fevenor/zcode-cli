import type { TuiOptions } from "@zcode/tui";
import { CLIENT_VERSION } from "@zcode-cli/server-client";
import { TuiHost, type HostOptions } from "./host.js";

export async function runTui(cwd: string, resumeSessionId?: string, options: Omit<HostOptions, "core" | "stdout" | "onExit"> = {}): Promise<number> {
  const exit = new AbortController();
  const host = new TuiHost(cwd, { ...options, onExit: () => exit.abort() });
  const { runTui: runOfficialTui } = await import("@zcode/tui");
  const tuiOptions: TuiOptions & {
    exitSignal: AbortSignal;
    registerPermissionHandler: TuiHost["registerPermissionHandler"];
    subscribeRuntimeState: TuiHost["subscribeRuntimeState"];
    isSessionBusy: TuiHost["isSessionBusy"];
    cancelActiveTurn: TuiHost["cancelActiveTurn"];
    serverUserMessages: boolean;
  } = {
    noColor: Boolean(process.env.NO_COLOR), stderr: process.stderr, stdin: process.stdin, stdout: process.stdout,
    version: `z-cli ${CLIENT_VERSION}`, workspaceDirectory: cwd, developerMode: false,
    locale: options.locale ?? "zh-CN", theme: options.theme ?? "auto", exitSignal: exit.signal,
    loadStartupOptions: () => host.loadStartupOptions(resumeSessionId),
    submitPrompt: host.submitPrompt, sendInput: host.sendInput, setMode: host.setMode,
    subscribeSessionEvents: host.subscribeSessionEvents, getMainSessionId: host.getMainSessionId,
    // 查询会启动工作区的外部工具进程，只在用户执行 /mcp 时请求。
    listModelOptions: host.listModelOptions,
    listWorkspacePathSuggestions: host.listWorkspacePathSuggestions,
    readClipboardImage: host.readClipboardImage, writeClipboardText: host.writeClipboardText,
    recallPreviousInput: host.recallPreviousInput,
    readSubagents: host.readSubagents, readSubagentTranscript: host.readSubagentTranscript,
    listWorkflowRuns: host.listWorkflowRuns, replayWorkflowRuns: host.replayWorkflowRuns,
    cancelBackgroundTask: host.cancelBackgroundTask,
    registerPermissionHandler: host.registerPermissionHandler,
    subscribeRuntimeState: host.subscribeRuntimeState,
    isSessionBusy: host.isSessionBusy,
    cancelActiveTurn: host.cancelActiveTurn,
    serverUserMessages: true,
  };
  try { return await runOfficialTui(tuiOptions); }
  finally { await host.dispose(); }
}
