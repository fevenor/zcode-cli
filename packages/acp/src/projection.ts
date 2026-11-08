import type { SessionUpdate, ToolKind } from "@agentclientprotocol/sdk";
import type { ConversationRow, Snapshot } from "@zcode-cli/server-client";

/** One projector per ACP session: row IDs are only unique inside that session. */
export class SessionProjector {
  private rows = new Map<number, ConversationRow>();
  private plan = "";
  private usage = "";
  private title: string | undefined;

  seed(rows: ConversationRow[]): void {
    for (const row of rows) this.rows.set(row.rowId, structuredClone(row));
  }

  project(rows: ConversationRow[], replay = false): SessionUpdate[] {
    const updates: SessionUpdate[] = [];
    for (const row of [...rows].sort((a, b) => a.rowId - b.rowId)) {
      const old = this.rows.get(row.rowId);
      if (JSON.stringify(old) === JSON.stringify(row)) continue;
      this.rows.set(row.rowId, structuredClone(row));
      if (row.visibility === "hidden" || row.kind === "turnHeader") continue;
      if (["assistantText", "reasoning", "userInput"].includes(row.kind)) {
        // The current client already owns its prompt. History and other clients' input
        // are replayed by load; local live user echoes would duplicate editor messages.
        if (row.kind === "userInput" && !replay) continue;
        const text = typeof row.text === "string" ? row.text : "";
        const before = typeof old?.text === "string" ? old.text : "";
        // ACP chunks cannot retract text. A server rewrite is a fresh message, explicitly marked.
        const rewritten = old && !text.startsWith(before);
        const delta = rewritten ? text : text.slice(before.length);
        if (delta) updates.push({
          sessionUpdate: row.kind === "userInput" ? "user_message_chunk" : row.kind === "reasoning" ? "agent_thought_chunk" : "agent_message_chunk",
          content: { type: "text", text: delta },
          _meta: { zcode: { rowId: row.rowId, turnId: row.turnId, ...(rewritten ? { replacesPrevious: true } : {}) } },
        });
        if (replay && row.kind === "userInput" && !old) {
          for (const attachment of row.attachments ?? []) {
            if (typeof attachment.ref !== "string") continue;
            updates.push({ sessionUpdate: "user_message_chunk", content: {
              type: "resource_link", uri: attachment.ref, name: attachment.fileName ?? "Attachment",
              ...(attachment.mime ? { mimeType: attachment.mime } : {}),
            } });
          }
        }
      } else if (row.kind === "toolCall") {
        const tool = toolProjection(row);
        updates.push(old ? { sessionUpdate: "tool_call_update", ...tool } : { sessionUpdate: "tool_call", ...tool });
      } else if (row.kind === "artifact" && !old && typeof row.ref === "string") {
        updates.push({ sessionUpdate: "agent_message_chunk", content: { type: "resource_link", uri: row.ref, name: row.displayName ?? "Artifact", mimeType: row.mimeType } });
      }
    }
    return updates;
  }

  state(snapshot: Snapshot): SessionUpdate[] {
    const updates: SessionUpdate[] = [];
    const previousPlan = this.plan;
    const plan = JSON.stringify(snapshot.plan ?? null);
    if (plan !== this.plan) {
      this.plan = plan;
      if (snapshot.plan || (previousPlan && previousPlan !== "null")) updates.push({ sessionUpdate: "plan", entries: (snapshot.plan?.items ?? []).map((item: any) => ({
        content: item.content, priority: "medium", status: item.status === "inProgress" ? "in_progress" : item.status,
      })) });
    }
    const context = snapshot.usage?.contextWindow;
    const usage = JSON.stringify(context ?? null);
    if (usage !== this.usage) {
      this.usage = usage;
      if (context && Number.isFinite(context.usedTokens) && Number.isFinite(context.maxTokens)) updates.push({
        sessionUpdate: "usage_update", used: context.usedTokens, size: context.maxTokens,
      });
    }
    const title = snapshot.meta?.title;
    if (typeof title === "string" && this.title !== title) {
      this.title = title;
      updates.push({ sessionUpdate: "session_info_update", title });
    }
    return updates;
  }
}

export function toolKind(name: string): ToolKind {
  const n = name.toLowerCase();
  if (/read|view|list|glob/.test(n)) return "read";
  if (/search|grep|find/.test(n)) return "search";
  if (/write|edit|patch/.test(n)) return "edit";
  if (/delete|remove/.test(n)) return "delete";
  if (/move|rename/.test(n)) return "move";
  if (/bash|shell|exec|terminal/.test(n)) return "execute";
  if (/fetch|browse/.test(n)) return "fetch";
  if (/question|ask|plan/.test(n)) return "think";
  return "other";
}

export function toolProjection(row: ConversationRow) {
  const status = row.status === "success" ? "completed" as const
    : ["error", "cancelled"].includes(row.status) ? "failed" as const
    : ["inputStreaming", "pendingApproval"].includes(row.status) ? "pending" as const : "in_progress" as const;
  const output = row.output?.text ?? row.error?.message ?? row.outputPreview?.text;
  const path = row.input?.file_path ?? row.input?.filePath ?? row.input?.path;
  return {
    toolCallId: String(row.toolCallId ?? row.entityId ?? row.rowId),
    title: String(row.toolName ?? "Tool"), kind: toolKind(String(row.toolName ?? "")), status,
    rawInput: row.input ?? row.inputText ?? null,
    ...(row.output !== undefined ? { rawOutput: row.output } : {}),
    ...(typeof output === "string" ? { content: [{ type: "content" as const, content: { type: "text" as const, text: output } }] } : {}),
    ...(typeof path === "string" ? { locations: [{ path }] } : {}),
    _meta: { zcode: { rowId: row.rowId, turnId: row.turnId, status: row.status } },
  };
}
