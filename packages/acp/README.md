# ACP adapter

`z-cli acp` speaks ACP v1 NDJSON on stdin/stdout using `@agentclientprotocol/sdk`'s stable entry point. It uses the shared `ClientCore`; model calls, tool execution, MCP processes and credentials remain on zcode server. Await `runAcpAgent(options)` until EOF cleanup completes.

Supported lifecycle: `initialize`, `session/new`, `load`, `list`, `resume`, `close`, `delete`, `prompt`, `cancel`, `set_mode`, and `set_config_option`. `load` replays user/assistant/thought/tool history; `resume` attaches without replay. A session permits one active prompt. Closing cancels active work and waits for the server; disconnect only cancels prompts started by this ACP connection.

`configOptions` exposes `mode`, `model`, and model-dependent `reasoning_effort`. Model IDs encode the provider and model components with `encodeURIComponent`, separated by `/`; use the advertised option values instead of constructing them. All changes are confirmed by server snapshots before returning the complete current options list. Legacy `modes` remains synchronized. Plan is derived from `config.planEnabled`, while the server's permission policy remains separate.

An ACP caller discovers these values at runtime:

1. Send `initialize` with protocol version 1 and the caller's capabilities. Read `agentCapabilities` for supported operations/content, and `_meta.zcode.extensions` for optional extensions.
2. Call `session/new`, `session/load`, or `session/resume`. Read each returned `configOptions` entry's `id`, `type`, `currentValue`, and `options`; each select option provides the machine-readable `value` and display `name`. `modes.availableModes` also serves clients that only support the older mode API.
3. Send `session/set_config_option` with `{sessionId, configId, value}`, using an advertised value. Replace the cached options with the full list in the response. Also process `session/update` notifications with `sessionUpdate: "config_option_update"`; changing the model can change or remove the reasoning choices.

For example, after selecting the returned Start Plan model option, a caller can send:

```json
{"jsonrpc":"2.0","id":3,"method":"session/set_config_option","params":{"sessionId":"<returned session ID>","configId":"reasoning_effort","value":"low"}}
```

Use `low` only if it appears in that session's advertised choices. `_zcode/list_models {}` is available after initialization for callers that need the catalog before creating a session. `available_commands_update` announces `/compact` and `/status`. ACP defines the request schemas; it does not expose an MCP-style `tools/list` for every method. Launch-time CLI arguments are a separate interface documented by `z-cli acp --help`; dynamic model choices come from the server, not a fixed command-line enum.

Text and `resource_link` prompts are supported. File resources use `fs/read_text_file` when the editor advertises it, so unsaved editor content is preserved; otherwise the complete URI and file path are sent for the server to resolve. Embedded text/resources and base64 images are supported via server attachment upload. Audio is rejected. Filesystem writes and terminal tools execute through server, not a duplicate ACP runtime.

MCP stdio, HTTP and SSE configurations are passed to the server with session isolation. Stdio commands must be absolute paths; arguments and environment entries are preserved without shell evaluation. Additional directories are validated as absolute paths. Server policy remains authoritative.

Permission requests preserve the server's option IDs and distinguish `allowOnce`, `allowAlways` and denial. Custom escalation options without an equivalent ACP permission kind are not presented as ordinary grants. User questions use standard `elicitation/create` form requests when the client advertises `elicitation.form`; multiple questions, multiple selections and free text map back to server `answer.content`. If no supported input surface exists, the adapter emits a visible explanation and declines. Workspace hook reviews require the dedicated server review surface; ACP cancels the waiting turn without granting approval.

Extensions are declared in initialization metadata:

- `_zcode/list_models {}` returns the server's model catalog.
- `_zcode/fork_session {sessionId,cwd,mcpServers?,additionalDirectories?,_meta?:{zcode?:{rowId?}}}` forks a server-supported response. The draft `session/fork` spelling is accepted for compatibility; it is not advertised as a stable ACP feature.
- A client advertising `clientCapabilities._meta.zcode.requestInput: true` may receive `_zcode/request_input {sessionId,interaction}` when standard form elicitation cannot represent the input. Return `{action:'accept'|'decline'|'cancel',optionId?,freeText?,content?}`. Sensitive fields are carried to that client for a suitable password-style input, never converted into an ordinary form.

`/compact` waits for authoritative compaction completion; `/status` shows current session configuration. These are announced through `available_commands_update`.

Validation lives in `scripts/tests/acp.test.mjs` (SDK connections and deterministic core fixtures) and `scripts/tests/live-acp.mjs` (fresh playground workspace against the running server). The live driver invokes models only with `--exercise` and selects Start Plan GLM-5.3-Flash at low effort; `--mcp` uses a deterministic local MCP fixture. `--fork` is a separate opt-in because a fork temporarily requires a second runtime; leave it disabled on memory-constrained hosts. It closes/deletes its own sessions and writes an inspectable JSON transcript. Full implementation limits and local evidence remain in `tmp/audit/2026-11-08`.
