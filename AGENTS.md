# zcode-cli maintenance

This repository is a terminal and ACP client for a local zcode server. Model execution, tools, persistence and permission authority belong to the server.

- `packages/server-client` owns discovery, authenticated RPC, workspace admission, session projection, commands, cancellation, uploads and runtime lifecycle. Frontends use ClientCore / ClientSession; do not add direct transport access to TUI or ACP.
- `packages/tui` hosts the official view components. `packages/acp` uses the pinned ACP SDK stable v1 API. Both consume the same authoritative snapshots.
- `packages/@zcode/*/src` and `packages/rpc/src` are upstream copies. Maintain adaptations as explicit patches under `packages/tui/patches`; `pnpm build` applies and reverses these in a finally block. Never edit the sibling official repository.
- Read `docs/protocol-notes.md` before protocol changes. Wire protocol is 3; snapshot protocol is 1. `planEnabled` is independent of permission mode. Default guarded. Workspace ID is the canonical server identity, never project ID.
- Use `pnpm build`, `pnpm test`, `pnpm build:binary`, `pnpm smoke`. All tool and integration scripts belong under scripts/tests or scripts/validation, never in production CLI commands.
- Generated files go to ignored `dist/`, `tmp/`, `playground/`. Audits, raw frames, host-specific state and investigation logs must not be committed. Tests use sanitized, synthetic fixtures.
- This host has about 7 GiB RAM and no swap. Build concurrency is at most 2. Run at most one model test session at once, under playground, using account:bigmodel-start-plan / GLM-5.3-Flash at low effort. Fork verification requires at most two resident sessions and must immediately release the child.
- Release owned session runtimes after testing, and delete only fixtures created by that test. Never use pkill or process-name matching to terminate anything. Session stop/close is distinct from deleting history or disposing a shared workspace process. Check memory before another runtime launch.
- Do not log tokens, credentials, raw prompts or user file contents. Diagnostic process collection must not capture environments or unredacted argument lists.
- Do not push without an explicit request.
