/** Project authoritative v4 rows into the unchanged official TUI event vocabulary. */
import type { SessionEvent } from "@zcode/contracts";
import type { TuiSubmitPromptResult } from "@zcode/tui";
import type { ConversationRow, Snapshot } from "@zcode-cli/server-client";

type Row = Partial<ConversationRow> & Record<string, any>;
export type FrameSink = (event: SessionEvent) => void;
export function rowText(row: Row): string { return typeof row.text === "string" ? row.text : ""; }
function inputOf(row: Row): Record<string, unknown> {
  if (row.input && typeof row.input === "object") return row.input;
  try { return JSON.parse(row.inputText || "{}"); } catch { return { input: row.inputText || "" }; }
}
function outputOf(row: Row): string {
  const out = row.output;
  if (typeof out === "string") return out;
  const content = out?.text ?? out?.content ?? out?.summary ?? "";
  return typeof content === "string" ? content : JSON.stringify(content);
}
function toolPart(row: Row): NonNullable<NonNullable<TuiSubmitPromptResult["restoredMessages"]>[number]["parts"]>[number] {
  return { type: "tool", toolCallId: row.toolCallId, toolName: row.toolName, input: inputOf(row),
    output: outputOf(row), error: row.error?.message,
    status: row.status === "success" ? "completed" : ["error", "cancelled"].includes(row.status) ? "failed" : row.status === "running" ? "running" : "pending",
    resultDisplay: row.output?.display ?? row.display };
}

/** The same structured parts are used on resume and live delivery. */
export function restoreRows(rows: readonly Row[]): NonNullable<TuiSubmitPromptResult["restoredMessages"]> {
  const messages: NonNullable<TuiSubmitPromptResult["restoredMessages"]> = [];
  for (const row of rows) {
    const id = `row-${row.rowId}`;
    if (row.kind === "userInput") {
      const attachments = (row.attachments ?? []).map((a: any) => `[${a.fileName ?? a.ref}]`).join(" ");
      messages.push({ id, role: "user", content: [rowText(row), attachments].filter(Boolean).join("\n") });
    } else if (row.kind === "assistantText" || row.kind === "reasoning" || row.kind === "toolCall") {
      const part = row.kind === "toolCall" ? toolPart(row) : { type: row.kind === "reasoning" ? "thought" as const : "text" as const, text: rowText(row) };
      messages.push({ id, role: "agent", content: row.kind === "assistantText" ? rowText(row) : "", parts: [part] });
    } else if (row.kind === "timelineMarker") {
      const marker = row.marker ?? {};
      const content = marker.type === "compact" ? `Context compaction: ${marker.status}${marker.tokensBefore != null ? ` (${marker.tokensBefore} → ${marker.tokensAfter ?? "?"} tokens)` : ""}`
        : marker.type === "goalSet" ? `Goal: ${marker.objective}` : marker.type === "checkpointRestored" ? `Files restored: ${marker.checkpointId}` : "";
      if (content) messages.push({ id, role: "system", content });
    }
  }
  return messages;
}

export class FrameToEventMapper {
  private rows = new Map<string, Row>();
  private snapshot?: Snapshot;
  private generation = 0;
  reset(): void { this.rows.clear(); this.snapshot = undefined; this.generation++; }
  seed(sessionId: string, rows: readonly Row[]): void { for (const row of rows) this.rows.set(`${sessionId}:${row.rowId}`, row); }
  private event(sessionId: string, row: Row, type: string, payload: unknown, suffix = ""): SessionEvent {
    return { id: `zcli:${this.generation}:${sessionId}:${row.rowId ?? "state"}:${type}:${suffix}`,
      sessionId, turnId: row.turnId || undefined, type, payload,
      timestamp: new Date(row.createdAt ?? Date.now()), traceId: "z-cli", sequenceNumber: row.createdAtSeq ?? 0 } as SessionEvent;
  }
  mapSnapshot(snapshot: Snapshot, sink: FrameSink, replay = false, changedRows?: readonly Row[], removedRowIds: readonly number[] = [], rowAppends: readonly { rowId: number; path: string; append: string }[] = []): void {
    const previous = this.snapshot;
    this.snapshot = snapshot;
    if (replay && !previous) { this.seed(snapshot.sessionId, snapshot.rows.window); return; }
    // Headers may precede their final text in the same delta batch. Emit terminals last.
    for (const id of removedRowIds) this.rows.delete(`${snapshot.sessionId}:${id}`);
    const rows = changedRows ?? snapshot.rows.window;
    const appendByRow = new Map(rowAppends.filter(change => change.path === "text").map(change => [change.rowId, change.append]));
    for (const row of rows) if (row.kind !== "turnHeader" || row.state === "running") this.mapRow(snapshot.sessionId, "upsert", row, sink, row.rowId === undefined ? undefined : appendByRow.get(row.rowId));
    for (const row of rows) if (row.kind === "turnHeader" && row.state !== "running") this.mapRow(snapshot.sessionId, "upsert", row, sink);
    if (previous?.config !== snapshot.config && JSON.stringify(previous?.config) !== JSON.stringify(snapshot.config)) sink(this.event(snapshot.sessionId, {}, "model_selected", { modelSelection: snapshot.config.modelSelection ?? { modelId: snapshot.config.model, providerId: snapshot.config.provider, options: { reasoningLevel: snapshot.config.thought } }, contextWindow: snapshot.usage?.contextWindow?.maxTokens }, String(snapshot.revision)));
    if (snapshot.usage && previous?.usage !== snapshot.usage && JSON.stringify(previous?.usage) !== JSON.stringify(snapshot.usage)) {
      const usage = snapshot.usage.cumulative ?? {};
      sink(this.event(snapshot.sessionId, {}, "model_complete", { model: snapshot.config.model, contextUsed: snapshot.usage.contextWindow?.usedTokens, contextWindow: snapshot.usage.contextWindow?.maxTokens,
        usage: { ...usage, totalTokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) } }, String(snapshot.seq)));
    }
    const beforeQueue = new Map((previous?.queue?.items ?? []).map((q: any) => [q.queueItemId ?? q.inputId ?? q.id ?? q.sourceCommandId, q]));
    const afterQueue = new Map((snapshot.queue?.items ?? []).map((q: any) => [q.queueItemId ?? q.inputId ?? q.id ?? q.sourceCommandId, q]));
    for (const [id, q] of afterQueue as Map<string, any>) if (!beforeQueue.has(id)) sink(this.event(snapshot.sessionId, {}, "turn_steer_queued", { pendingInputId: id, input: q.text ?? q.payload?.text ?? "", queueLength: afterQueue.size }, `${snapshot.seq}:${id}`));
    for (const [id] of beforeQueue) if (!afterQueue.has(id)) sink(this.event(snapshot.sessionId, {}, "turn_steer_drained", { pendingInputIds: [id] }, `${snapshot.seq}:${id}`));
    for (const work of snapshot.backgroundWorks ?? []) {
      const old = (previous?.backgroundWorks ?? []).find((w: any) => w.workId === work.workId);
      if (old === work || JSON.stringify(old) === JSON.stringify(work)) continue;
      const type = ["completed", "failed", "cancelled", "stopped"].includes(work.status) ? "background_task_completed" : old ? "background_task_updated" : "background_task_started";
      sink(this.event(snapshot.sessionId, {}, type, { ...work, taskId: work.workId, taskType: work.kind ?? work.type, command: work.title }, `${snapshot.seq}:${work.workId}`));
    }
  }
  mapRow(sessionId: string, _op: string, row: Row, sink: FrameSink, appendedText?: string): void {
    const key = `${sessionId}:${row.rowId}`;
    const old = this.rows.get(key);
    if (old === row || (appendedText === undefined && JSON.stringify(old) === JSON.stringify(row))) return;
    this.rows.set(key, row);
    const emit = (type: string, payload: unknown, suffix = "") => sink(this.event(sessionId, row, type, payload, suffix));
    if (row.kind === "turnHeader") {
      if (row.executionKind === "controlOnly") return;
      if (row.state === "running" && old?.state !== "running") emit("turn_started", { turnNumber: row.createdAtSeq, input: "" }, "start");
      if (row.state !== "running" && old?.state !== row.state) {
        // Every text row has already been projected above. The vendor fallback only compares
        // its last message, so supplying a concatenation here would duplicate multi-part turns.
        emit("turn_complete", { response: "", tokenCount: row.outputTokens ?? 0, toolCallCount: [...this.rows.values()].filter(r => r.turnId === row.turnId && r.kind === "toolCall").length,
          duration: row.activeMs ?? Math.max(0, (row.endedAt ?? row.startedAt) - row.startedAt), resultType: row.state === "completedSuccess" ? "success" : row.state === "completedInterrupted" ? "cancelled" : "error_during_execution" }, row.state);
      }
    } else if (row.kind === "userInput" && !old) {
      emit("user_message", { content: rowText(row), messageId: `row-${row.rowId}`, attachments: row.attachments });
    } else if (row.kind === "assistantText" || row.kind === "reasoning") {
      const full = rowText(row), before = rowText(old ?? {});
      const id = `row-${row.rowId}`;
      const delta = appendedText ?? (full.startsWith(before) ? full.slice(before.length) : "");
      if (delta.length > 0) emit("model_streaming", { delta, kind: row.kind === "reasoning" ? "reasoning_delta" : "text_delta", assistantMessageId: id }, String(full.length));
      if (row.state !== "streaming" && old?.state !== row.state) emit("model_streaming", { delta: "", kind: row.kind === "reasoning" ? "reasoning_end" : "finish", assistantMessageId: id, done: true }, row.state);
    } else if (row.kind === "toolCall") {
      const base = { toolCallId: row.toolCallId, toolName: row.toolName };
      if (!old || old.inputText !== row.inputText) emit("tool_call_scheduled", { ...base, input: inputOf(row) }, row.inputText);
      if (row.status === "running") emit("tool_call_progress", { ...base, ...row.progress, outputPreview: row.outputPreview }, JSON.stringify([row.progress, row.outputPreview]));
      if (row.status === "success" && old?.status !== "success") emit("tool_call_result", { ...base, duration: Math.max(0, (row.endedAt ?? 0) - (row.startedAt ?? 0)), result: { content: outputOf(row), display: row.output?.display ?? row.display, metadata: { display: row.output?.display ?? row.display } } }, "success");
      if (["error", "cancelled"].includes(row.status) && old?.status !== row.status) emit("tool_call_error", { ...base, error: row.error ?? { message: "Tool cancelled" } }, row.status);
    } else if (row.kind === "timelineMarker" && row.marker?.type === "compact") {
      const m = row.marker;
      const status = m.status === "running" ? "started" : ["success", "noop"].includes(m.status) ? "completed" : "failed";
      emit(`compact_${status}`, { operationId: row.sourceCommandId ?? `compact-${row.rowId}`, trigger: m.origin, command: "/compact", status: m.status === "noop" ? "skipped" : status, tokensBefore: m.tokensBefore, tokensAfter: m.tokensAfter, reason: status === "failed" ? `Compaction ${m.status}` : undefined }, m.status);
    } else if (row.kind === "subagent") {
      emit(["success", "failed", "cancelled", "completed"].includes(row.status) ? "subagent_stopped" : "subagent_spawned", { ...row, childSessionId: row.childSessionId ?? row.sessionId }, row.status);
    }
  }
}
