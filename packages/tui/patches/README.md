# Official TUI integration patch

Source: `zcode-official` commit `a9fe401e`, `apps/zcode-cli/packages/tui/src/`; the original copy is kept unchanged in `packages/@zcode/tui/src/`.

`official-tui-host.patch` adds an optional host abort signal to request normal renderer shutdown, retains plain tool output in live transcript parts, exposes permission registration and runtime busy/cancellation hooks for resumed or automatic turns, deduplicates authoritative user rows against local echoes, applies explicit context usage and theme updates, preserves restored context usage, includes edit in mode selection, and prevents inherited workflow approval bypass for server-originated permission requests. Structured server questions use their already normalized protocol shape, including free-text-only requests. The serverUserMessages option makes the server row the sole source for ordinary user messages, preventing ACK/echo races. Model execution and protocol admission stay in ClientCore.

Apply from repository root with `git apply packages/tui/patches/official-tui-host.patch` immediately before building `@zcode/tui`. Build its declarations and bundled runtime, then restore the patched source files in a `finally` block with `git apply --reverse packages/tui/patches/official-tui-host.patch`. The deployment must include the rebuilt vendor artifact. `@zcode-cli/tui` accepts the additive signal through an intersection type, so its source typecheck does not depend on leaving this patch applied.

Validation: the host tests exercise normal exit dispatch; the patched vendor should also be exercised in PTY to verify terminal cleanup and tool-output expansion.
