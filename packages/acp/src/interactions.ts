import { RequestError, type ClientCapabilities, type ElicitationPropertySchema, type SessionUpdate } from "@agentclientprotocol/sdk";
import type { PendingInteraction, InteractionAnswer, ProtocolObject } from "@zcode-cli/server-client";
import type { ClientRequests } from "./content.js";
import { toolKind } from "./projection.js";

export async function requestInteraction(sessionId: string, interaction: PendingInteraction, capabilities: ClientCapabilities, client: ClientRequests, notify: (update: SessionUpdate) => Promise<void>, signal: AbortSignal): Promise<InteractionAnswer> {
  const payload = interaction.payload;
  signal.throwIfAborted();
  if (interaction.kind === "workspaceHookReview") {
    await notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Workspace hook review needs the server review interface. This turn has been cancelled; no hook approval was granted." } });
    throw new Error("Workspace hook review is not available through ACP");
  }
  if (interaction.kind === "permission") {
    const kindMap: Record<string, "allow_once" | "allow_always" | "reject_once"> = { allowOnce: "allow_once", allowAlways: "allow_always", deny: "reject_once" };
    // Custom/fullAccess options have no honest ACP permission kind; don't invent one.
    const options = (payload.options ?? []).filter((option: ProtocolObject) => kindMap[option.kind]).map((option: ProtocolObject) => ({
      optionId: option.optionId, name: option.label, kind: kindMap[option.kind],
    }));
    if (!options.length) {
      await notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Permission request cannot be represented by this client: ${payload.summary ?? payload.toolName}. The operation was declined.` } });
      return { action: "decline" };
    }
    const response = await client.request("session/request_permission", {
      sessionId, options,
      toolCall: { toolCallId: payload.toolCallId ?? interaction.interactionId, title: payload.summary ?? payload.toolName ?? "Permission required", kind: toolKind(payload.toolName ?? ""), status: "pending", rawInput: payload.detail ?? null },
    }, signal);
    if (response?.outcome?.outcome === "cancelled") return { action: "cancel" };
    const selected = options.find((option: ProtocolObject) => option.optionId === response?.outcome?.optionId);
    if (response?.outcome?.outcome !== "selected" || !selected) throw RequestError.invalidParams(undefined, "Client selected an unknown permission option");
    return { optionId: selected.optionId };
  }

  // Standard form elicitation handles plain input and AskUserQuestion's multiple questions.
  // Sensitive inputs require the extension so clients can provide a password field.
  if (interaction.kind === "userInput" && capabilities.elicitation?.form && !payload.sensitive) {
    const questions: ProtocolObject[] = payload.questions ?? [];
    const properties: Record<string, ElicitationPropertySchema> = {};
    const required: string[] = [];
    for (const [index, question] of questions.entries()) {
      const key = `question_${index}`;
      const choices = (question.options ?? []).map((option: ProtocolObject) => ({ const: String(option.value ?? option.label), title: String(option.label), ...(option.description ? { description: String(option.description) } : {}) }));
      properties[key] = question.multiSelect
        ? { type: "array", title: question.header ?? question.question, description: question.question, items: { anyOf: choices }, minItems: 1 }
        : { type: "string", title: question.header ?? question.question, description: question.question, ...(choices.length ? { oneOf: choices } : {}) };
      if (payload.freeText) properties[`${key}_other`] = { type: "string", title: `${question.header ?? question.question} — Other answer`, description: "Optional free-text answer; used instead of the choices when provided." };
      else required.push(key);
    }
    if (!questions.length) {
      const choices = (payload.options ?? []).map((option: ProtocolObject) => ({ const: String(option.optionId), title: String(option.label) }));
      properties.answer = { type: "string", title: "Answer", ...(choices.length && !payload.freeText ? { oneOf: choices } : {}) };
      required.push("answer");
    }
    const response = await client.request("elicitation/create", { sessionId, ...(payload.toolCallId ? { toolCallId: payload.toolCallId } : {}), mode: "form", message: payload.prompt ?? "Input required", requestedSchema: { type: "object", properties, required } }, signal);
    if (response?.action === "cancel" || response?.action === "decline") return { action: response.action };
    if (response?.action !== "accept" || !response.content || typeof response.content !== "object") throw RequestError.invalidParams(undefined, "Invalid elicitation answer");
    if (questions.length) {
      const answers: Record<string, string> = {};
      for (const [index, question] of questions.entries()) {
        const key = `question_${index}`;
        const other = response.content[`${key}_other`];
        const value = payload.freeText && typeof other === "string" && other.trim() ? other : response.content[key];
        const values = Array.isArray(value) ? value : [value];
        if (!values.length || values.some(v => typeof v !== "string" || !v.trim())) throw RequestError.invalidParams(undefined, "Missing question answer");
        if (!question.multiSelect && values.length > 1) throw RequestError.invalidParams(undefined, "Multiple answers to a single-choice question");
        if (value !== other && (question.options ?? []).length && values.some(v => !question.options.some((o: ProtocolObject) => (o.value ?? o.label) === v))) throw RequestError.invalidParams(undefined, "Unknown question choice");
        answers[question.question] = values.join(", ");
      }
      return { action: "accept", content: { ...(payload.input ?? {}), answers } };
    }
    const value = response.content.answer;
    if (typeof value !== "string" || !value.trim()) throw RequestError.invalidParams(undefined, "Missing input answer");
    if ((payload.options ?? []).some((o: ProtocolObject) => o.optionId === value)) return { optionId: value };
    if (!payload.freeText && payload.options?.length) throw RequestError.invalidParams(undefined, "Unknown input option");
    return { freeText: value, action: "accept", content: { answer: value } };
  }

  const extension = capabilities._meta?.zcode as { requestInput?: boolean } | undefined;
  if (extension?.requestInput) {
    const response = await client.request("_zcode/request_input", { sessionId, interaction }, signal);
    if (!response || !["accept", "decline", "cancel"].includes(response.action)) throw RequestError.invalidParams(undefined, "Invalid zcode input response");
    return { action: response.action, ...(typeof response.optionId === "string" ? { optionId: response.optionId } : {}), ...(typeof response.freeText === "string" ? { freeText: response.freeText } : {}), ...(response.content && typeof response.content === "object" ? { content: response.content } : {}) };
  }
  await notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `This operation needs interactive input (${payload.prompt ?? interaction.kind}). The ACP client does not support the required input form; the operation was declined. Enable elicitation.form or the zcode requestInput extension.` } });
  return { action: "decline" };
}
