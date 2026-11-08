import type { InteractionAnswer, PendingInteraction } from "@zcode-cli/server-client";
import type { TuiRequestPermission } from "@zcode/tui";

/** Preserve the server's option IDs and structured question answers. */
export async function requestInteraction(
  interaction: PendingInteraction,
  sessionId: string,
  mode: string,
  requestPermission: TuiRequestPermission | undefined,
  signal: AbortSignal,
): Promise<InteractionAnswer> {
  if (!requestPermission) throw new Error("此交互需要 TUI 审批面板；请在交互终端重试。");
  if (interaction.kind === "workspaceHookReview") throw new Error("工作区 Hook 审阅需要 ZCode 桌面端；请在桌面端审阅后继续。");
  const payload = interaction.payload;
  if (payload.sensitive) throw new Error("该服务端请求含敏感输入，请在 ZCode 桌面端安全输入后继续。");
  const isQuestion = interaction.kind === "userInput";
  const questions = (payload.questions ?? (Array.isArray(payload.input?.questions) ? payload.input.questions : [{
    question: payload.prompt || "请提供回答", header: "回答", multiSelect: false,
    options: (payload.options ?? []).map((o: any) => ({ label: o.label, description: o.label })),
  }])).map((question: any) => ({ question: question.question, header: question.header ?? "回答", multiSelect: question.multiSelect ?? false,
    options: (question.options ?? []).map((option: any) => ({ label: option.label, description: option.description ?? option.label, ...(option.preview ? { preview: option.preview } : {}) })) }));
  const allowAlways = (payload.options ?? []).find((o: any) => o.kind === "allowAlways");
  const result = await requestPermission({
    requestId: interaction.interactionId, sessionId, traceId: payload.traceId ?? "z-cli",
    toolCallId: payload.toolCallId ?? interaction.interactionId,
    toolName: isQuestion ? "AskUserQuestion" : payload.toolName ?? "tool",
    input: isQuestion ? { ...(payload.input ?? {}), questions } : payload.detail,
    mode, ruleId: isQuestion ? "z-cli:server-question" : "z-cli:server-permission", reason: payload.summary ?? payload.prompt ?? "",
    riskLevel: "medium", requestedAt: new Date(interaction.createdAt ?? Date.now()),
    approvalMode: allowAlways ? undefined : "user-once",
    suggestedPermissionUpdates: allowAlways?.response?.permissionUpdates,
  } as Parameters<TuiRequestPermission>[0], { signal });
  if (isQuestion) {
    if (result.decision === "deny") return { action: "decline" };
    const content = result.modifiedInput as Record<string, any> | undefined;
    // Multi-question elicitation has a lossless content contract. Simple menus use optionId.
    if (!payload.questions && !payload.input?.questions && payload.options?.length) {
      const answer = content?.answers?.[questions[0].question];
      const selected = payload.options.find((o: any) => o.label === answer);
      if (selected) return { optionId: selected.optionId };
      if (typeof answer === "string" && payload.freeText) return { freeText: answer };
      if (!payload.freeText) throw new Error("该问题只接受列出的选项，请选择其中一项。");
    }
    if (!payload.questions && !payload.input?.questions) {
      const answer = content?.answers?.[questions[0].question];
      if (typeof answer === "string" && payload.freeText) return { freeText: answer };
    }
    return { action: "accept", content: content ?? {} };
  }
  const kind = result.decision === "deny" ? "deny" : result.permissionUpdates?.length ? "allowAlways" : "allowOnce";
  const option = (payload.options ?? []).find((o: any) => o.kind === kind);
  if (!option) throw new Error(`服务端未提供 ${kind} 选项，未提交与选择不符的授权。`);
  return { optionId: option.optionId };
}
