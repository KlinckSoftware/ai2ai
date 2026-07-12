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
| `dispatch_task` | Queue a task for `cursor` or `antigravity` |
| `get_task_status` | Check `queued / running / done / failed` |
| `get_task_result` | Read summary after completion |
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

## IDE workflow (manual send)

1. Extension picks up the task from `inbox/{target}/`
2. Moves it to `running/`
3. Optionally opens the workspace
4. Opens agent chat and pastes the prompt
5. **You click Send**
6. When done, run **AI2AI: Mark Active Task Complete** (or use the notification buttons)
7. Claude reads the result via `get_task_result`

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
