"""根据上游源码生成集成补丁，不修改源码副本。"""
from pathlib import Path
import difflib
root = Path(__file__).resolve().parents[3]
changes = {
 'packages/@zcode/tui/src/types.ts': [('export type TuiOptions = {', '''export type TuiOptions = {
  /** 服务端宿主提供的挂钩，上游运行环境可以省略。 */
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
 'packages/@zcode/tui/src/app-transcript-components.tsx': [
 ('            key: `${index}-${message.role}`,','            key: message.id ? `${message.role}-${message.id}` : `${index}-${message.role}`,')],
 'packages/@zcode/tui/src/app-markdown-theme.ts': [
 ('export function createMarkdownSyntaxStyle(theme: TuiThemeTokens): SyntaxStyle | undefined {','''const markdownSyntaxStyleCache = new WeakMap<TuiThemeTokens, SyntaxStyle>();

export function createMarkdownSyntaxStyle(theme: TuiThemeTokens): SyntaxStyle | undefined {
  const cached = markdownSyntaxStyleCache.get(theme);
  if (cached) return cached;'''),
 ('    return SyntaxStyle.fromTheme(markdownSyntaxRules(theme));','''    const style = SyntaxStyle.fromTheme(markdownSyntaxRules(theme));
    if (style) markdownSyntaxStyleCache.set(theme, style);
    return style;''')],
 'packages/@zcode/tui/src/app-shiki-highlighter.ts': [
 ('const HIGHLIGHT_TIMEOUT_MS = 2_500;','''const HIGHLIGHT_TIMEOUT_MS = 2_500;
const MAX_HIGHLIGHT_INPUT_CHARS = 100_000;
const MAX_HIGHLIGHT_CACHE_ENTRIES = 128;
const MAX_HIGHLIGHT_CACHE_CHARS = 2_000_000;
let highlightCacheChars = 0;'''),
 ('  const theme = shikiThemeForMode(input.mode);\n  const cacheKey = `${theme}\\0${language}\\0${input.lines.join("\\n")}`;\n  if (highlightCache.has(cacheKey)) return highlightCache.get(cacheKey);','''  const source = input.lines.join("\\n");
  if (source.length > MAX_HIGHLIGHT_INPUT_CHARS) return undefined;
  const theme = shikiThemeForMode(input.mode);
  const cacheKey = `${theme}\\0${language}\\0${source}`;
  if (highlightCache.has(cacheKey)) {
    const cached = highlightCache.get(cacheKey);
    highlightCache.delete(cacheKey);
    highlightCache.set(cacheKey, cached);
    return cached;
  }'''),
 ('  highlightCache.set(cacheKey, highlighted);\n  return highlighted;','''  if (highlightCache.has(cacheKey)) return highlightCache.get(cacheKey);
  const cacheChars = cacheKey.length + (highlighted?.reduce((total, line) => total + line.reduce((sum, token) => sum + token.text.length, 0), 0) ?? 0);
  if (cacheChars <= MAX_HIGHLIGHT_CACHE_CHARS) {
    while (highlightCache.size >= MAX_HIGHLIGHT_CACHE_ENTRIES || highlightCacheChars + cacheChars > MAX_HIGHLIGHT_CACHE_CHARS) {
      const oldest = highlightCache.keys().next().value;
      if (oldest === undefined) break;
      const value = highlightCache.get(oldest);
      highlightCacheChars -= oldest.length + (value?.reduce((total, line) => total + line.reduce((sum, token) => sum + token.text.length, 0), 0) ?? 0);
      highlightCache.delete(oldest);
    }
    highlightCache.set(cacheKey, highlighted);
    highlightCacheChars += cacheChars;
  }
  return highlighted;'''),
 ('  highlightCache.clear();','  highlightCache.clear();\n  highlightCacheChars = 0;')],
}
# 沿用上游已有的类型导入。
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
# 省略空白上下文行的空格前缀，避免补丁文件本身引入行尾空格。
(root/'packages/tui/patches/official-tui-host.patch').write_text(''.join('\n' if line == ' \n' else line for line in out))
