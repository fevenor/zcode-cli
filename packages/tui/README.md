# TUI host

`runTui(cwd, resumeSessionId?, options?)` hosts the official view with `ClientCore`. Options include `dataDir`, `mode`, structured `model`, `locale`, and `theme`. Default mode is `guarded`. The view contains no direct model/runtime access.

The registry in `src/commands.ts` is shared by completion and dispatch. It includes the official 20 commands and six aliases, plus status, diagnostics, queue, guide, background, copy, diff, permissions, theme, close and exit. Unknown commands fail locally. `/clear` means `/new`, matching the official command. Session selections carry stable IDs, and file rewind confirmation is tied to the preview revision and log epoch.

`/init`, `/skill <name> [task]`, and `/workflow <task>` deliberately expand into a model task and wait for its result. They do not claim completion from command admission. `/workflow list` and `/workflow run <name>` use the saved-workflow service. `/compact` waits for a matching timeline terminal state. `/login` uses the server OAuth provider list and authorization URL; `/login status` polls completion. `/logout` confirms the effect on the shared server account.

`/close` selects a session runtime to close while retaining history. Running work requires confirmation, then cancellation and an idle state before close. Exiting detaches shared/running sessions; idle sessions owned by the client may be released by the core. Opening a cold session to inspect or close it currently passes through the core's normal attach flow.

The permanent snapshot subscription covers streamed text/reasoning, tools and diffs, input queues, subagent directories, workflow journal progress, context use, and background work. Ordinary user transcript rows come from the server. Permission requests preserve the server's allow-once/allow-always/deny option IDs; question replies retain answers and annotations. Resume restores typed history parts rather than text alone.

Local facilities include bounded workspace path suggestions, image/file uploads, in-memory input recall, clipboard images using `wl-paste`/`xclip`, and clipboard text using platform tools or OSC 52. Input recall is not written to a separate local history file. Restored input history comes only from the selected session.

The original vendor files remain unchanged. The small integration patch and its source explanation live in `patches/`; the root build applies it only while producing vendor artifacts. The patch supplies missing host lifecycle hooks and preserves ordinary tool output.

Known protocol/view boundaries are explicit errors: `/expert` has no exposed counterpart for the official local expert runtime (use `/workflow`), sensitive free-text interactions and workspace Hook review require the desktop surface, and the current v4 compact command does not accept custom instructions. Clipboard image reading currently covers Linux graphical clipboard backends. These are not presented as completed actions.

Validation:

```sh
pnpm --filter @zcode-cli/tui build
node packages/tui/tests/host.test.mjs
```

The tests use controlled core/session fixtures and actual host, mapper and interaction code. They cover registry/dispatch, stable selection, model/mode, queue/guide admission, compaction, attachments, authentication confirmation, graceful close, restored approvals, answer fidelity, history and replay. Real server and PTY verification belongs to the root integration run.
