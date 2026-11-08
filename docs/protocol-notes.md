# Server protocol

Verified against local server 3.17.2; upstream reference a9fe401e. The source snapshot is reference material, not proof of shipped behavior. The exploratory evidence is retained locally in ignored tmp/audit/2026-11-08.

Discovery reads `.zcode/server/run/{status.json,ingress-token}` and `install.json` under HOME or ZCODE_DATA_BASE_DIR. Preflight checks `/api/server-info` remote protocol 1. Authenticated `/ws` uses the official SocketProtocol and ChannelClient. Service calls take an argument array. The conversation handshake validates wire version 3; projection snapshots use version 1.

Workspace admission needs an explicit project root. A registered ancestor does not authorize an arbitrary child cwd. Create carries projectId at channel-parameter level and canonical `remote:server:<installationId>:<absolute cwd>` as payload.workspaceId. A session-scoped MCP configuration must be passed before runtime creation; load passes supplied MCP and additional directories through resumeSession.

The listener is installed before subscribe. Initial frames can precede ACK. ACK is wrapped as `{ack:{subscriptionId,mode,logEpoch}}`. Only the matching workspace/topic/subscription/generation may enter the bounded wire assembler. Snapshots replace state; deltas use the upstream immutable reducer. Whole state keys are replaced, not deep merged. seq controls stream continuity, revision controls CAS. A sequence gap resubscribes; a reconnect can resume using epoch/seq. Mutations are correlated by stable command ID and their business ACK is checked; uncertain transport outcomes are queried and never blindly retried.

Model/mode changes use baseRevision and confirm the resulting projection. Plan is independent: entering plan can leave config.mode=guarded and set planEnabled=true. Effective mode is plan in that case. Exiting plan preserves the explicitly selected permission mode. Create can accept while requested config fails; the client confirms configuration before exposing the new session.

Rows include turnHeader, userInput, assistantText, reasoning, toolCall and timelineMarker. Actual turn terminal values are completedSuccess, completedInterrupted and failed. Prompt completion belongs to the input's sourceCommandId/turnId, not the next arbitrary terminal row. Multiple assistant rows contribute to the answer. Permissions and questions are state.pendingInteractions, including initial snapshots. Original option IDs and structured question answers are returned through resolveInteraction.

History uses paginated conversationRowsRangeV4 with epoch checks. Server 3.17.2 legacy readSessionMessages/readSessionEvents schema drift makes those unsuitable for transcript replay. Empty deferred drafts may disappear after closing before any prompt has persisted them; the client lists its attached drafts but does not invent durable history.

Session close calls the server's closeSession lifecycle, which freezes admission, pauses goals, cancels execution, releases MCP/app resources and confirms cleanup. stopSessionRuntime uses the same lifecycle release path and can unload an existing session without opening a conversation. Persistent history survives; deleteSession is a separate soft deletion. The containing process can serve several workspaces and need not exit or immediately return all allocator memory. Never call disposeWorkspace merely to close one session: it may affect other workspaces in the shared process.

Limits: unsupported wire versions fail explicitly. Workspace hook trust review and masked sensitive input require the desktop settings/input surface. Expert workflow execution has no corresponding server service entry. No model execution or local tool runner is reimplemented in this client.
