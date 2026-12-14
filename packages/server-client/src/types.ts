/** JSON from the versioned server boundary. Runtime validation lives in protocol.mjs. */
export type ProtocolObject = Record<string, any>;
export type Mode = "guarded" | "plan" | "build" | "edit" | "yolo";
export interface ModelSelection { providerId: string; modelId: string; options?: { reasoningLevel?: string } }
export interface ModelOption extends ProtocolObject {
  providerId: string;
  providerName: string;
  modelId: string;
  name: string;
  reasoningLevels: string[];
}
export interface ConversationRow extends ProtocolObject {
  rowId: number;
  turnId: string;
  kind: string;
  createdAt: number;
  createdAtSeq: number;
}
export interface PendingInteraction extends ProtocolObject {
  interactionId: string;
  kind: "permission" | "userInput" | "workspaceHookReview";
  payload: ProtocolObject;
  anchorRowId: number | null;
}
export interface Snapshot extends ProtocolObject {
  sessionId: string;
  logEpoch: string;
  seq: number;
  revision: number;
  config: { provider: string; model: string; thought: string; thoughtLevels: string[]; mode: string; modelSelection?: ModelSelection; followupMode: string; [key: string]: any };
  rows: { window: ConversationRow[]; [key: string]: any };
  control: ProtocolObject;
  pendingInteractions: PendingInteraction[];
  backgroundWorks: ProtocolObject[];
  queue: ProtocolObject;
}
export type SessionChange =
  | { type: "snapshot"; snapshot: Snapshot; previous?: Snapshot; replay: boolean; changedRows?: readonly ConversationRow[]; removedRowIds?: readonly number[]; rowAppends?: readonly { rowId: number; path: string; append: string }[] }
  | { type: "connection"; state: "reconnecting" | "connected" }
  | { type: "error"; error: Error; detached?: boolean };
export interface SessionOptions {
  mode?: Mode;
  model?: ModelSelection;
  additionalDirectories?: string[];
  mcpServers?: ProtocolObject[];
}
export interface Attachment { ref: string; fileName: string; mime: string; bytes: number; [key: string]: unknown }
/** Plan is independent from the underlying permission policy on current servers. */
export function effectiveMode(snapshot: Snapshot): Mode {
  return snapshot.config.planEnabled === true ? 'plan' : snapshot.config.mode as Mode;
}
export interface PromptInput {
  text: string;
  attachments?: Attachment[];
  delivery?: "startNow" | "queue" | "guide";
  heldQueueDisposition?: "clearQueueAndSend" | "keepQueueAndSend";
  expectedHeldQueueItemIds?: string[];
}
export interface TurnResult { sessionId: string; turnId: string; commandId: string; status: "completed" | "cancelled"; text: string; snapshot: Snapshot }
export type InteractionAnswer = { optionId?: string; freeText?: string; action?: "accept" | "decline" | "cancel"; content?: ProtocolObject };
export type InteractionHandler = (interaction: PendingInteraction, signal: AbortSignal) => Promise<InteractionAnswer>;
export interface SubmitOptions { signal?: AbortSignal; interactionSignal?: AbortSignal; onInteraction?: InteractionHandler }
