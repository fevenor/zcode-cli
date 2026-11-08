import type { ProtocolObject, Snapshot } from './types.js';
export const conversationTopicFrameSchema: unknown;
export const helloMessageSchema: { parse(value: unknown): ProtocolObject };
export const commandAckSchema: { parse(value: unknown): ProtocolObject };
export const v4ConversationRowsRangeResultSchema: { parse(value: unknown): ProtocolObject };
export const zcodeProtocolMcpServerSchema: { parse(value: unknown): ProtocolObject };
export const COMMANDS_REQUIRING_BASE_REVISION: ReadonlySet<string>;
export const ROW_TARGETING_COMMANDS: ReadonlySet<string>;
export function parseCommandEnvelope(value: unknown): { ok: true; envelope: ProtocolObject } | { ok: false; error: Error };
export function applyConversationDeltas(snapshot: Snapshot, deltas: ProtocolObject[]): Snapshot;
export class TopicWireFrameAssembler {
  constructor(schema: unknown);
  accept(value: any): ({ kind: 'complete'; frame: ProtocolObject; deliveryKind: string } | { kind: 'fault'; fault: ProtocolObject })[];
  reset(): void;
}
