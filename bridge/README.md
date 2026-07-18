# ai2ai bridge

Stdio MCP server that lets Claude (Code or Desktop) dispatch tasks to the `~/.ai2ai` file
queue, poll their status, and read back results and artifacts produced by an IDE agent.

## Install

```powershell
cd bridge
npm install
npm run build
```

This compiles TypeScript to `dist/index.js` (entry point `dist/index.js`, see `bin` in
`package.json`).

## Register with Claude

**Claude Code CLI:**

```powershell
claude mcp add ai2ai -- node "C:\path\to\ai2ai\bridge\dist\index.js"
```

Or add a project-level `.mcp.json` from
[config/claude_code.mcp.example.json](../config/claude_code.mcp.example.json).

**Claude Desktop:** copy [config/claude_desktop_config.example.json](../config/claude_desktop_config.example.json)
into `%APPDATA%\Claude\claude_desktop_config.json`, merging the `ai2ai` entry into your
existing `mcpServers` block, then restart Claude Desktop.

In both cases, update the `node` argument to the actual path of
`bridge/dist/index.js` on your machine.

## MCP tools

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

Queue order: `high` priority first, then `normal`, then `low`; ties broken by `createdAt`.

### Example dispatch payload

```json
{
  "target": "cursor",
  "prompt": "Fix the failing test in Foo.kt",
  "workspace": "C:\\path\\to\\your-project",
  "context": {
    "files": ["app/src/Foo.kt"],
    "images": ["C:\\path\\to\\screenshot.png"],
    "branch": "main"
  },
  "mode": "agent",
  "priority": "normal"
}
```

`context.images` takes absolute local paths (extension must be one of `dispatch_task` accepts —
png/jpg/jpeg/gif/webp/bmp/svg). Each path is validated to exist before the task is queued. The
extension stages copies into the task's in-workspace `inputs/` folder and references them with
`@<relative path>` in the injected prompt, which Antigravity's Gemini agent opens and views as
pixels via its file-viewing tool — the same mechanism `context.files` uses, just for images the
agent didn't already have in the repo.

The full task shape (required fields, enums, status values) is the JSON Schema at
[schemas/task.v1.json](../schemas/task.v1.json).

## Config / env

The bridge always uses `~/.ai2ai` as the queue root (see `src/paths.ts`) — there is no
override for that on the bridge side (the extension has a `queueRoot` setting; see
[extension/README.md](../extension/README.md#settings)).

`open_ide_workspace` launches the IDE executable. It looks for an override environment
variable first, then falls back to the known Windows install path:

| IDE | Env override | Default (Windows) |
|-----|---------------|--------------------|
| Antigravity | `AI2AI_ANTIGRAVITY_CLI` | `%LOCALAPPDATA%\Programs\Antigravity IDE\bin\antigravity-ide.cmd` |
| Cursor | `AI2AI_CURSOR_CLI` | `%LOCALAPPDATA%\Programs\cursor\resources\app\bin\cursor.cmd`, else `cursor` on `PATH` |

Set the relevant env var if your IDE is installed somewhere non-standard, or isn't on Windows.

## Development

```powershell
cd bridge
npm run build
npm start
```

`npm run dev` builds and starts in one step.

## Troubleshooting

- **Claude can't see the `ai2ai` tools** — confirm `claude mcp add` (or the config file) points
  at an existing `dist/index.js`; run `npm run build` first, the dist folder is not committed.
- **`dispatch_task` succeeds but nothing happens in the IDE** — the extension isn't installed,
  isn't running, or its `ai2ai.target` doesn't match the `target` you dispatched to. See
  [extension/README.md](../extension/README.md).
- **`open_ide_workspace` doesn't launch the IDE** — the default install path wasn't found;
  set `AI2AI_ANTIGRAVITY_CLI` / `AI2AI_CURSOR_CLI` to the executable's full path.
- **`wait_for_task` times out repeatedly** — the IDE agent is stuck or the IDE is closed; the
  extension auto-fails tasks after `ai2ai.taskTimeoutMs` (default 10 min) once claimed, so a
  perpetual timeout usually means the task was never claimed — check the IDE is open with the
  extension active.
- **`read_task_artifact` refuses a file** — files larger than 12 MB are not inlined as
  base64; read them from the path in `get_task_result` instead.
- **Queue files pile up** — `outbox/` and `cancelled/` are not auto-pruned; it's safe to
  delete old entries manually.
