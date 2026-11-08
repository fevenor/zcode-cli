import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
await build({
  stdin: { contents: `
    export { TopicWireFrameAssembler } from './packages/@zcode/shared/src/zcode-protocol-v4/wire-assembler.ts';
    export { conversationTopicFrameSchema, helloMessageSchema, v4ConversationRowsRangeResultSchema } from './packages/@zcode/shared/src/zcode-protocol-v4/transport.ts';
    export { applyConversationDeltas } from './packages/@zcode/shared/src/zcode-protocol-v4/apply.ts';
    export { parseCommandEnvelope, commandAckSchema, COMMANDS_REQUIRING_BASE_REVISION, ROW_TARGETING_COMMANDS } from './packages/@zcode/shared/src/zcode-protocol-v4/command.ts';
    export { zcodeProtocolMcpServerSchema } from './packages/@zcode/shared/src/zcode-protocol/index.ts';
  `, resolveDir: root, loader: 'ts' },
  outfile: root + 'packages/server-client/dist/protocol.mjs', bundle: true,
  platform: 'node', format: 'esm', target: 'node22', logLevel: 'warning',
});
