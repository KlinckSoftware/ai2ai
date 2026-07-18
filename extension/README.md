# ai2ai extension

VS Code-style IDE extension for **Cursor** and **Antigravity**. Watches its target's inbox in
the `~/.ai2ai` queue, opens the IDE agent chat, injects the prompt, and (in agent mode) waits
for a completion summary so the task finishes hands-free.

## Build

```powershell
cd extension
npm install
npm run build
```

(`npm run watch` recompiles on change during development.)

## Install

### Dev mode (run from source, no packaging)

```powershell
code --extensionDevelopmentPath "C:\path\to\ai2ai\extension"
```

For **Cursor**, use its executable if `code` is not on `PATH`:

```powershell
cursor --extensionDevelopmentPath "C:\path\to\ai2ai\extension"
```

For **Antigravity**, use its own executable the same way, then set `ai2ai.target` to
`antigravity` in settings.

### Packaged .vsix (for sideloading)

```powershell
cd extension
npm install
npx @vscode/vsce package
```

This produces `ai2ai-<version>.vsix` in `extension/`. `.vsix` and `dist/` are gitignored, so
build it locally or in CI (see [.github/workflows/release.yml](../.github/workflows/release.yml)).

**Sideload into Cursor / Antigravity / VS Code:**

1. Open the Extensions panel (`Ctrl+Shift+X`).
2. Click the `...` menu -> **Install from VSIX...**
3. Pick the `.vsix` file you built.
4. Reload the window if prompted.

Both Cursor and Antigravity can run the extension simultaneously on the same machine (each
watches only its own `inbox/{target}/` folder and only claims `running/` tasks matching its
own target).

## Settings

All settings live under the `ai2ai.*` prefix (see `contributes.configuration` in
`package.json`):

| Setting | Default | Description |
|---|---|---|
| `ai2ai.target` | `"cursor"` | Which IDE inbox this instance watches: `cursor` or `antigravity` |
| `ai2ai.queueRoot` | `""` | Override the queue root directory (default: `~/.ai2ai`) |
| `ai2ai.pollIntervalMs` | `2000` | How often to check for new tasks |
| `ai2ai.autoOpenWorkspace` | `true` | Open the task's workspace before injecting the prompt |
| `ai2ai.autoSubmit` | `false` | Attempt to auto-submit the prompt after paste (experimental) |
| `ai2ai.autoComplete` | `true` | Auto-complete agent-mode tasks by watching for the result file, instead of requiring manual "Mark Complete" |
| `ai2ai.taskTimeoutMs` | `600000` | Auto-fail a running task if no result file appears within this many ms (measured from claim); `0` disables |
| `ai2ai.pasteDelayMs` | `300` | Delay between opening agent chat and pasting the prompt |
| `ai2ai.chatOpenCommands` | `[]` | Override the command IDs tried (in order) to open agent chat; empty = built-in defaults for the target |
| `ai2ai.submitCommands` | `[]` | Override the command IDs tried (in order) to auto-submit the pasted prompt; empty = built-in defaults |

### Chat-open command defaults

| Target | Default commands tried in order |
|--------|-----------------|
| `cursor` | `composer.newAgentChat`, `aichat.newchataction`, `workbench.action.chat.open` |
| `antigravity` | `antigravity.startNewConversation`, `antigravity.openAgent`, `antigravity.agentSidePanel.open`, `antigravity.agentSidePanel.focus`, `antigravity.toggleChatFocus` |

**Antigravity gets fully automatic delivery**: the extension calls
`antigravity.sendPromptToAgentPanel`, which delivers *and submits* the prompt (the IDE asks
you to allow the command once, the first time). No manual send needed; only Mark Complete
remains manual unless `ai2ai.autoComplete` handles it.

If direct delivery fails, injection falls back to opening chat and pasting. If every chat-open
command fails, the prompt stays on the clipboard and a notification asks you to paste
manually — the task is never lost. Run **AI2AI: List Chat Commands** to dump every
chat-related command ID available in the running IDE, useful for filling in
`ai2ai.chatOpenCommands` on an unfamiliar IDE version.

## Hands-free auto-complete

Agent-mode tasks run hands-free when `ai2ai.autoComplete` is on (default):

1. Extension picks up the task from `inbox/{target}/`, moves it to `running/`.
2. Optionally opens the workspace.
3. Submits the prompt to the agent.
4. The injected prompt carries a completion protocol: the agent saves any produced files into
   an artifacts folder and writes a summary file when done.
5. The extension watches for that summary file; once it stops changing, it auto-completes the
   task (collecting artifact paths), moves it to `outbox/`, and shows an informational toast —
   no button to click.
6. Claude reads the summary via `get_task_result` and any images via `read_task_artifact`.

If the agent writes `FAILED: <reason>` as the first line, the task is marked failed with that
reason. If no result file appears within `ai2ai.taskTimeoutMs`, the extension auto-fails the
stuck task and advances the queue, so a stalled agent or a closed IDE never wedges the queue. A
result file already on disk (even mid-write) suppresses the timeout.

Turn `ai2ai.autoComplete` off (or dispatch with `mode` = `ask`/`plan`) to fall back to manual
**AI2AI: Mark Active Task Complete**.

### Why writes go into the workspace (approval avoidance)

Antigravity prompts for approval on any agent write **outside the open workspace folder** (an
`OUTSIDE_WORKSPACE` guard in its language server — no setting disables it; only per-conversation
*Turbo* mode does). So when a folder is open, the extension points the completion protocol at
an **in-workspace staging folder** — `<workspace>/.ai2ai/<taskId>/` (`result.md` + `artifacts/`)
— which the agent writes to without a prompt. The extension then relocates the artifacts to
`~/.ai2ai/results/<taskId>.artifacts/` and deletes the staging folder, so Claude still reads
everything from `~/.ai2ai`.

If no folder is open in Antigravity, it falls back to writing directly under
`~/.ai2ai/results/` (which will prompt once). Caveat: if the workspace's `.gitignore` ignores
`.ai2ai`, the write hits Antigravity's `GITIGNORED` approval instead — either un-ignore it or
enable Turbo.

The extension also sweeps orphan staging folders every ~30s: any `<workspace>/.ai2ai/<taskId>/`
whose task is not active and not currently running is removed (only UUID-named folders are
touched). This cleans up folders left by a crash or a timeout-failed task that an agent later
wrote into.

### Image / artifact requests

Ask the IDE agent (e.g. Gemini in Antigravity) to generate an image and it flows straight
back: the agent saves the file into the task's artifacts folder; on completion its absolute
path appears in `get_task_result` -> `artifacts`, and `read_task_artifact` returns the image
inline.

To let the agent *see* local images (not just produce them), a dispatched task can carry
`context.images` — absolute local paths. Before injecting the prompt, the extension copies
each one into the task's in-workspace staging folder at `<workspace>/.ai2ai/<taskId>/inputs/`
(basename collisions get a `1-`, `2-`, ... prefix on the second and later occurrence) and adds
an "Attached images" block to the prompt with one `@<workspace-relative path>` line per image.
Antigravity's Gemini agent opens `@`-referenced workspace paths with its file-viewing tool and
reads the pixels inline — this is the same mechanism used for `context.files`, just pointed at
copied images instead of existing repo files. If a source image fails to copy it is skipped and
noted as `(unavailable: <basename>)` rather than failing the task. If no workspace folder is
open, the extension falls back to referencing the original absolute path directly (may trigger
Antigravity's out-of-workspace approval prompt). The staged `inputs/` folder is cleaned up along
with the rest of the per-task staging folder (see above and the orphan sweep).

## Workspace switching

If a task carries a `workspace` and it differs from the current one, the extension asks before
opening it. Opening reloads the window; the claim survives on disk and the extension
re-injects the prompt automatically after the reload (claims younger than 2 minutes are
treated as our own interrupted claim). Older orphaned `running/` tasks surface a notification
with Re-inject / Mark Complete / Mark Failed.

## Auto-submit (experimental)

`ai2ai.autoSubmit` defaults to `false`. When enabled, the extension tries unofficial commands
per target (override with `ai2ai.submitCommands`):

- Cursor: `composer.startGeneration`, `workbench.action.chat.submit`
- Antigravity: `workbench.action.chat.submit`

Availability varies by IDE version — keep manual send as the fallback.

## Commands

- `AI2AI: Process Queue Now`
- `AI2AI: Show Active Task`
- `AI2AI: Mark Active Task Complete`
- `AI2AI: Mark Active Task Failed`
- `AI2AI: List Chat Commands` (diagnostic)

## Development

```powershell
cd extension
npm run watch
```
