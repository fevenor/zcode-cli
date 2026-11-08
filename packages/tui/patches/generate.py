"""Regenerate the explicit integration patch without modifying vendored sources."""
from pathlib import Path
import difflib
root = Path(__file__).resolve().parents[3]
changes = {
 'packages/@zcode/tui/src/types.ts': [('export type TuiOptions = {', '''export type TuiOptions = {
  /** Server-host integration: all hooks are optional for the original runtime. */
  exitSignal?: AbortSignal;
  serverUserMessages?: boolean;
  registerPermissionHandler?: (handler: TuiRequestPermission) => () => void;
  subscribeRuntimeState?: (listener: (state: { busy: boolean; activeTurnId?: string }) => void) => () => void;
  isSessionBusy?: () => boolean;
  cancelActiveTurn?: () => Promise<void>;''')],
 'packages/@zcode/tui/src/tui.tsx': [('  const closed = new Promise<number>((resolve) => {','  const handleHostExit = () => onExit(0);\n  options.exitSignal?.addEventListener("abort", handleHostExit, { once: true });\n  const closed = new Promise<number>((resolve) => {'),('      destroyed = true;','      destroyed = true;\n      options.exitSignal?.removeEventListener("abort", handleHostExit);'),('  const result = await closed;','  if (options.exitSignal?.aborted) onExit(0);\n  const result = await closed;')],
 'packages/@zcode/tui/src/app-tool-transcript.ts': [('          resultDisplay: resultDisplayFromPayload(payload),','          output: stringField(asRecord(payload.result), "content"),\n          resultDisplay: resultDisplayFromPayload(payload),'),('      ...(patch.error ? { error: patch.error } : {}),','      ...(patch.error ? { error: patch.error } : {}),\n      ...(patch.output ? { output: patch.output } : {}),')],
 'packages/@zcode/tui/src/app.tsx': [
 ('  useTuiThemeSync(options);','  const [theme, setTheme] = useState(initialResult?.theme ?? options.theme);\n  useTuiThemeSync({ ...options, theme });'),
 ('  const applyResult = useTuiApplyResult({','  const applyHostResult = useTuiApplyResult({'),
 ('  const applySessionEvent = useSessionEventApplier({', '''  const applyResult = useCallback((result: TuiSubmitPromptResult, preserveTurnState = false) => {
    if (result.theme) setTheme(result.theme);
    applyHostResult(result, preserveTurnState);
  }, [applyHostResult]);

  const applySessionEvent = useSessionEventApplier({'''),
 ('  const resolveSubmittedText = useCallback(', '''  React.useEffect(() => options.registerPermissionHandler?.(requestPermission), [options.registerPermissionHandler, requestPermission]);
  React.useEffect(() => options.subscribeRuntimeState?.((state) => {
    setBusy(state.busy);
    setActiveTurnId(state.activeTurnId as TurnId | undefined);
  }), [options.subscribeRuntimeState]);

  const resolveSubmittedText = useCallback('''),
 ('  useTuiKeyboardControls({','  useTuiKeyboardControls({\n    cancelActiveTurn: options.cancelActiveTurn,')],
 'packages/@zcode/tui/src/app-keyboard.ts': [
 ('type UseTuiKeyboardControlsOptions = {','type UseTuiKeyboardControlsOptions = {\n  cancelActiveTurn?: () => Promise<void>;'),
 ('  onExit,\n  pasteClipboardImage,','  onExit,\n  cancelActiveTurn,\n  pasteClipboardImage,'),
 ('          if (busy) {\n            abortControllerRef.current?.abort();', '          if (busy) {\n            abortControllerRef.current?.abort();\n            if (!abortControllerRef.current && cancelActiveTurn) void cancelActiveTurn().catch(error => setStatus(String(error)));'),
 ('        onExit,\n        pasteClipboardImage,','        onExit,\n        cancelActiveTurn,\n        pasteClipboardImage,')],
 'packages/@zcode/tui/src/app-submit.ts': [
 ('    input.setBusy(false);','    input.setBusy(input.options.isSessionBusy?.() ?? false);'),
 ('      if (!compactCommand) {','      if (!compactCommand && (!input.options.serverUserMessages || input.text.startsWith("/"))) {'),
 ('  } else {\n    input.setMessages((current) => [','  } else if (!input.options.serverUserMessages || input.text.startsWith("/")) {\n    input.setMessages((current) => [')],
 'packages/@zcode/tui/src/app-submit-controller.ts': [('      if (!text) {', '      if (!text && input.draftAttachmentsRef.current.length === 0) {')],
 'packages/@zcode/tui/src/app-events.ts': [
 ('    case SessionEventType.AssistantMessage:', '''    case SessionEventType.UserMessage: {
      const content = stringField(payload, "content") ?? "";
      const id = stringField(payload, "messageId");
      if (!content && !id) break;
      handlers.setMessages(current => {
        if (id && current.some(message => message.id === id)) return current;
        const local = current.findLastIndex(message => message.role === "user" && (!message.id || message.id.startsWith("local-user")) && message.content === content);
        if (local >= 0) return current.map((message, index) => index === local ? { ...message, id } : message);
        return [...current, { id, content, role: "user" }];
      });
      break;
    }
    case SessionEventType.AssistantMessage:'''),
 ('  const nextUsage = usageFromPayload(payload);\n  if (nextUsage) {','  const nextUsage = usageFromPayload(payload);\n  const contextUsed = numberField(payload, "contextUsed");\n  const contextWindow = numberField(payload, "contextWindow");\n  if (contextUsed !== undefined || contextWindow !== undefined) setContextUsage(current => ({ ...current, ...(contextUsed !== undefined ? { contextUsed } : {}), ...(contextWindow !== undefined ? { contextWindow } : {}) }));\n  if (nextUsage) {'),
 ('    if (nextUsage.inputTokens > 0) {','    if (contextUsed === undefined && nextUsage.inputTokens > 0) {')],
 'packages/@zcode/tui/src/app-permission.ts': [
 ('  type PermissionBrokerResult,','  type PermissionBrokerResult,\n  type AskUserQuestionInput,'),
 ('        request.toolName === CREATE_WORKFLOW_TOOL_NAME ||\n        request.toolName === AMEND_WORKFLOW_TOOL_NAME','        !request.ruleId?.startsWith("z-cli:server-") &&\n        (request.toolName === CREATE_WORKFLOW_TOOL_NAME || request.toolName === AMEND_WORKFLOW_TOOL_NAME)'),
 ('          ? AskUserQuestionInputSchema.safeParse(request.input)','          ? request.ruleId === "z-cli:server-question"\n            ? { success: true as const, data: request.input as AskUserQuestionInput }\n            : AskUserQuestionInputSchema.safeParse(request.input)')],
 'packages/@zcode/tui/src/app-mode.ts': [('export const TUI_SWITCHABLE_MODES = ["plan", "build", "guarded", "yolo"] as const;','export const TUI_SWITCHABLE_MODES = ["plan", "build", "edit", "guarded", "yolo"] as const;')],
 'packages/@zcode/tui/src/app-mode-command.ts': [('  build: "Ask before each file changes.",','  build: "Ask before each file changes.",\n  edit: "Allow workspace edits with server permission policy.",')],
 'packages/@zcode/tui/src/app-result.ts': [
 ('      if (preserveTurnState) {','      if (preserveTurnState) {\n        if (result.selection) input.setSelection(createSelectionState(result.selection));'),
 ('        input.setContextUsage({});','        input.setContextUsage(validContextUsage(result.projection ?? {}));')],
}
# TuiSubmitPromptResult is not imported in the original app, so extend its existing type import.
name='packages/@zcode/tui/src/app.tsx'
original=(root/name).read_text()
if 'import type { TuiOptions }' in original:
 changes[name].append(('import type { TuiOptions }','import type { TuiOptions, TuiSubmitPromptResult }'))
else:
 assert 'TuiSubmitPromptResult' in original, 'Update type import patch for new upstream app'
out=[]
for name, replacements in changes.items():
 old=(root/name).read_text()
 new=old
 for a,b in replacements:
  assert new.count(a)==1,(name,a,new.count(a))
  new=new.replace(a,b)
 out.extend(difflib.unified_diff(old.splitlines(True),new.splitlines(True),fromfile='a/'+name,tofile='b/'+name))
(root/'packages/tui/patches/official-tui-host.patch').write_text(''.join(out))
