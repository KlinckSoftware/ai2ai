# AI2AI Bridge

Dispatch coding tasks from **Claude Desktop** or **Claude Code CLI** to **Cursor Desktop** or **Antigravity IDE** without spawning paid CLI agents.

Claude stays the orchestrator. The IDE extension opens agent chat with the prompt prefilled. You click **Send** manually in v1.

## Architecture

```
Claude (MCP client)
  -> ai2ai-bridge (stdio MCP, ~/.ai2ai queue)
    -> IDE extension (polls inbox, injects prompt)
      -> Cursor / Antigravity agent chat (subscription usage)
```

Queue layout:

```
~/.ai2ai/
  inbox/cursor/        # tasks waiting for Cursor
  inbox/antigravity/   # tasks waiting for Antigravity
  running/             # claimed by an IDE instance
  outbox/              # done / failed results
  cancelled/           # cancelled before pickup
  results/             # agent-written summaries (<id>.result.md) + artifacts (<id>.artifacts/)
  windows/             # per-window presence heartbeats (open_ide_workspace reads these)
```

## Quick start

### 1. Build the bridge

```powershell
cd bridge
npm install
npm run build
```

### 2. Register MCP in Claude Desktop

Copy `config/claude_desktop_config.example.json` into:

`%APPDATA%\Claude\claude_desktop_config.json`

Merge the `ai2ai` entry into your existing `mcpServers` block. Update the path if your repo lives elsewhere.

Restart Claude Desktop.

### 3. Register MCP in Claude Code CLI

Either add a project `.mcp.json` from `config/claude_code.mcp.example.json`, or run:

```powershell
claude mcp add ai2ai -- node "C:\Users\Owner\Documents\AndroidApps\ai2ai\bridge\dist\index.js"
```

### 4. Install the IDE extension

```powershell
cd extension
npm install
npm run build
```

**Cursor:** Extensions panel -> `...` -> Install from VSIX, or run from sources:

```powershell
code --extensionDevelopmentPath "C:\Users\Owner\Documents\AndroidApps\ai2ai\extension"
```

For Cursor, use the Cursor executable if `code` is not on PATH:

```powershell
cursor --extensionDevelopmentPath "C:\Users\Owner\Documents\AndroidApps\ai2ai\extension"
```

**Antigravity:** Same extension, but set `ai2ai.target` to `antigravity` in settings (see `config/antigravity.settings.example.json`).

### 5. Configure each IDE instance

| IDE | Setting | Value |
|-----|---------|-------|
| Cursor | `ai2ai.target` | `cursor` |
| Antigravity | `ai2ai.target` | `antigravity` |

Both can run simultaneously on the same machine. Each watches its own inbox folder, and each instance only touches `running/` tasks that match its own target.

**Antigravity gets fully automatic delivery**: the extension calls
`antigravity.sendPromptToAgentPanel`, which delivers **and submits** the prompt
(verified on 1.107.0 — the IDE asks you to allow the command once). No manual
Send needed; only Mark Complete remains manual.

If direct delivery fails, injection falls back to opening chat and pasting.
Fallback command IDs, tried in order (override with `ai2ai.chatOpenCommands`):

| Target | Default commands |
|--------|-----------------|
| `cursor` | `composer.newAgentChat`, `aichat.newchataction`, `workbench.action.chat.open` |
| `antigravity` | `antigravity.startNewConversation`, `antigravity.openAgent`, `antigravity.agentSidePanel.open`, `antigravity.agentSidePanel.focus`, `antigravity.toggleChatFocus` |

If every command fails, the prompt stays on the clipboard and a notification tells you to paste manually — the task is never lost. `ai2ai.pasteDelayMs` (default 300) controls the delay between opening chat and pasting. The `AI2AI: List Chat Commands` command dumps every chat-related command ID available in the running IDE.

## Usage from Claude

Ask Claude to use the `ai2ai` MCP tools:

```
Dispatch this to Cursor:
Fix the failing unit test in Foo.kt. Workspace is C:\Users\Owner\Documents\AndroidApps\myapp
```

Claude should call `dispatch_task`, then poll with `get_task_status` / `get_task_result`.

### MCP tools

| Tool | Purpose |
|------|---------|
| `open_ide_workspace` | Open the target IDE at a folder (call with the current project folder before dispatch, so the agent works in-workspace and doesn't hit the out-of-workspace prompt). Skips launching if a live window is already open on that folder (via the extension's `windows/` heartbeats) |
| `dispatch_task` | Queue a task for `cursor` or `antigravity` |
| `get_task_status` | Check `queued / running / done / failed` |
| `get_task_result` | Read summary + artifact paths after completion |
| `read_task_artifact` | Fetch a produced file (e.g. a generated image) — images returned inline, other files as base64 |
| `wait_for_task` | Block until done/failed/cancelled or timeout (default 120s, max 600s) — preferred over polling |
| `list_pending` | Inspect queue (target filter applies to running tasks too) |
| `cancel_task` | Cancel before IDE pickup |

Queue order: `high` priority first, then `normal`, then `low`; ties by `createdAt`.

### Example dispatch payload

```json
{
  "target": "cursor",
  "prompt": "Fix the failing test in Foo.kt",
  "workspace": "C:\\Users\\Owner\\Documents\\AndroidApps\\myapp",
  "context": {
    "files": ["app/src/Foo.kt"],
    "branch": "main"
  },
  "mode": "agent",
  "priority": "normal"
}
```

## IDE workflow (auto-complete)

Agent-mode tasks run hands-free when `ai2ai.autoComplete` is on (default):

1. Extension picks up the task from `inbox/{target}/`, moves it to `running/`
2. Optionally opens the workspace
3. Submits the prompt to the agent (Antigravity: `sendPromptToAgentPanel`; Cursor: open chat + paste, with auto-submit optional)
4. The injected prompt carries a **completion protocol**: the agent saves any produced files into an artifacts folder and writes a summary file when done
5. The extension watches for that summary file; once it stops changing it auto-completes the task (collecting artifact paths), moves it to `outbox/`, and shows an informational toast — **no button to click**

### Why writes go into the workspace (approval avoidance)

Antigravity prompts for approval on any agent write **outside the open workspace folder** (an `OUTSIDE_WORKSPACE` guard in its language server — no `settings.json` key disables it; only per-conversation *Turbo* mode does). So when a folder is open, the extension points the completion protocol at an **in-workspace staging folder** — `<workspace>/.ai2ai/<taskId>/` (`result.md` + `artifacts/`) — which the agent writes to without a prompt. The extension (not gated by the agent's approval system) then relocates the artifacts to `~/.ai2ai/results/<taskId>.artifacts/` and deletes the staging folder, so Claude still reads everything from `~/.ai2ai`.

If no folder is open in Antigravity, it falls back to writing directly under `~/.ai2ai/results/` (which will prompt once). Caveat: if the workspace's `.gitignore` ignores `.ai2ai`, the write hits Antigravity's `GITIGNORED` approval instead — either un-ignore it or enable Turbo.

The extension also sweeps orphan staging folders every ~30s: any `<workspace>/.ai2ai/<taskId>/` whose task is not active and not currently running is removed (only UUID-named folders are touched). This cleans up a folder recreated by an agent that wrote after a timeout-fail, or leftovers from a crash, so the repo doesn't accumulate stale staging dirs.
6. Claude reads the summary via `get_task_result` and any images via `read_task_artifact`

If the agent writes `FAILED: <reason>` as the first line, the task is marked failed with that reason.

If no result file appears within `ai2ai.taskTimeoutMs` (default 10 min from claim; `0` disables), the extension auto-fails the stuck task and advances the queue — so a stalled agent or a closed IDE never wedges the queue. A result file already on disk (even mid-write) suppresses the timeout, so a slow-but-finishing agent isn't killed; raise the setting for genuinely long tasks.

Turn `ai2ai.autoComplete` off (or dispatch with `mode` = `ask`/`plan`) to fall back to manual **AI2AI: Mark Active Task Complete**.

### Image / artifact requests

Ask the IDE agent (e.g. Gemini in Antigravity) to generate an image and it flows straight back:

```
Dispatch to antigravity (mode agent):
Generate a 1024x1024 app icon: a minimalist blue fox head on white. Save it as icon.png.
```

The agent saves `icon.png` into the task's artifacts folder; on completion its absolute path appears in `get_task_result` → `artifacts`, and `read_task_artifact` returns the image inline so Claude can view it directly.

Extension commands:

- `AI2AI: Process Queue Now`
- `AI2AI: Show Active Task`
- `AI2AI: Mark Active Task Complete`
- `AI2AI: Mark Active Task Failed`

## Auto-submit (later)

`ai2ai.autoSubmit` defaults to `false`. When enabled, the extension tries unofficial commands per target (override with `ai2ai.submitCommands`):

- Cursor: `composer.startGeneration`, `workbench.action.chat.submit`
- Antigravity: `workbench.action.chat.submit`

Availability varies by IDE version. Keep manual send as the fallback.

## Workspace switching

If a task carries a `workspace` and it differs from the current one, the extension asks before opening it. Opening reloads the window; the claim survives on disk and the extension re-injects the prompt automatically after the reload (claims younger than 2 minutes are treated as our own interrupted claim). Older orphaned `running/` tasks surface a notification with Re-inject / Mark Complete / Mark Failed.

## Cost model

| Approach | Billing |
|----------|---------|
| Claude dispatches via MCP | Small Claude context per tool call |
| `cursor agent -p` / Claude subagents | CLI/API agent usage (avoided) |
| IDE extension + agent chat | Cursor / Antigravity subscription |

## Security

The bridge can inject arbitrary prompts into your IDE agent. Keep it local-only. Do not expose the queue directory over the network.

## Development

```powershell
# Bridge
cd bridge && npm run build && npm start

# Extension
cd extension && npm run watch
```

## Roadmap

- [ ] HTTP/WebSocket transport for lower latency
- [ ] Cursor hooks for automatic completion detection
- [ ] Stable auto-submit when IDE exposes a public API
- [ ] Task routing rules (Android -> Antigravity, web -> Cursor)
