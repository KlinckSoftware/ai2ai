---
name: ai2ai-dispatch
description: >
  Offload a coding task or image generation to a Cursor/Antigravity IDE agent via the
  ai2ai MCP bridge, so the work runs on the IDE subscription instead of Claude API tokens.
  Use when the user says "dispatch to antigravity/cursor", "use ai2ai", "send this to the
  IDE agent", "have the subscription agent do X", "generate an image with antigravity/gemini",
  or otherwise wants a task handed to a local IDE agent. Covers dispatching, hands-free
  auto-complete, and reading results/generated images back.
---

# AI2AI dispatch

Route a task from Claude to a local IDE agent (Antigravity or Cursor) through the `ai2ai`
MCP server. The IDE agent burns the user's **subscription** quota; Claude only pays for the
small MCP calls. Repo: the `ai2ai` project (this bridge + extension), typically checked out
at a path like `C:\path\to\ai2ai`.

## Preconditions (verify before promising hands-free)

1. The `ai2ai` MCP server is registered (tools `mcp__ai2ai__*` present). If missing, it needs
   re-adding in an interactive session: `claude mcp add ai2ai -- node "C:\path\to\ai2ai\bridge\dist\index.js"`.
2. The target IDE is **open**, with the `ai2ai` extension installed and `ai2ai.target` set to
   that IDE. If the IDE is closed, the task sits queued until it opens — tell the user.
3. Hands-free completion needs a **workspace folder** — but the extension **auto-opens the
   task's workspace with no confirmation click** (opt-out: `ai2ai.autoOpenWorkspace=false`), so
   a live window on the wrong folder is fine; dispatch and it switches itself.
4. After sideloading a new extension VSIX, **already-open IDE windows keep running the old
   version** — restart/reload the window or the update silently doesn't apply.

## Dispatch flow

0. **(Optional, Antigravity) Pick the model first, if it needs changing:**
   `set_model { target: "antigravity", model }` (e.g. `claude-opus-4.6`, `gemini-3.6-flash-high`).
   Do this BEFORE step 1 — it force-closes Antigravity to write the setting, so `open_ide_workspace`
   in step 1 then relaunches with the model applied. Skip it if the current model is already right
   (it's per-conversation, set-once-then-inherited, not per dispatch). See "Selecting the model" below.
1. **Open the IDE on the current session's project folder:**
   `open_ide_workspace { target, workspace: <the cwd / project root you are working in> }`.
   This makes the agent operate in the same repo you are, and makes its writes in-workspace so
   there is no out-of-workspace approval prompt. The tool checks the extension's window
   heartbeats first: if a live window is already open on that exact folder it returns
   `alreadyOpen: true` and launches nothing (dispatch immediately); otherwise it launches the
   IDE — wait a few seconds for the window before dispatching.
2. `dispatch_task { target: "antigravity"|"cursor", prompt, mode: "agent", workspace }`
   — pass the **same `workspace`** you opened in step 1. Always use `mode: "agent"` for hands-free
   (only agent mode has the file tools the completion protocol needs). Returns a `taskId`.
   To let the agent SEE local images (screenshots, mockups, photos), add
   `context: { images: ["<absolute path>", ...] }` — the bridge validates them, the extension
   copies them into the task's in-workspace staging `inputs/` folder, and the injected prompt
   references them as `@paths`, which the Antigravity agent's file viewer loads as actual pixels
   (empirically verified). Supported: png/jpg/jpeg/gif/webp.
3. `wait_for_task { taskId, timeoutSeconds }` — blocks until done/failed. On a timeout it
   returns the current state; just call it again, do **not** re-dispatch (that double-queues).
4. `get_task_result { taskId }` — read `result.summary` and `result.artifacts` (absolute paths).
5. `read_task_artifact { taskId, path? }` — pull a generated file back; images return inline
   so you can view them. Omit `path` for the first artifact.

## How hands-free actually works (and its one requirement)

The dispatched prompt carries a completion protocol: the agent writes its summary + any files
into a folder, and the extension auto-completes the task from that summary — no popup, no typed
summary. Antigravity prompts on any agent write **outside the open workspace**, so the extension
targets an in-workspace staging folder (`<workspace>/.ai2ai/<taskId>/`) and then relocates
artifacts to `~/.ai2ai/results/`. Therefore:

- **A folder must be open in the IDE** or the agent write falls back to `~/.ai2ai` and prompts once.
- If the open repo **gitignores `.ai2ai`**, Antigravity's separate GITIGNORED guard prompts —
  un-ignore it, pick a repo that doesn't, or the user enables Turbo mode in the agent panel.
- The bridge's Antigravity delivery command needs a **one-time "allow" click** the first time
  in a fresh IDE install; after that it's silent.

## Selecting the model (Antigravity)

`set_model { target: "antigravity", model }` chooses which model the agent uses. The model is
**per-conversation, set once, then inherited** — it applies to the picker and every NEW
conversation, NOT per dispatch. So call `set_model` once, then dispatch normally.

- `model` accepts a friendly id (`gemini-3.6-flash-high`, `gemini-3.5-flash-medium`,
  `gemini-3.1-pro-high`, `gemini-3.1-pro-low`, `claude-sonnet-4.6`, `claude-opus-4.6`, …), a
  placeholder name (`M71`), or a raw enum number.
- It works by writing Antigravity's persisted model preference in its global `state.vscdb`, which
  **requires closing the IDE** (it locks the DB and rewrites state on exit). So `set_model`
  **force-closes all Antigravity windows**, then you relaunch with `open_ide_workspace` (or the
  next `dispatch_task`). Sequence: `set_model` → `open_ide_workspace` → `dispatch_task`.
- It refuses if a task is running for the target (would interrupt it) unless `force: true`.
- Antigravity only — Cursor stores its selection differently and is not supported.

## Image generation specifics

Antigravity's Gemini image output is **non-deterministic in size and format** — it often ignores
a requested 512×512 / PNG and returns ~1024×1024, frequently JPEG-encoded even when the filename
ends in `.png`. So:

- **Prompt subject + style, not dimensions/format.** e.g. "minimalist flat-design green owl head,
  solid white background, no text". Don't waste tokens specifying size/encoding it will ignore.
- **Do** name the output file in the prompt (e.g. "save it as owl.png") — the filename is honored
  even if the encoding isn't.
- Expect the artifact under `result.artifacts`; view it with `read_task_artifact`.

## Failure / stuck handling

- Agent-reported failure: the result summary's first line is `FAILED: <reason>` and the task is
  marked `failed`.
- Stuck-task timeout is **idle-based**: `ai2ai.taskTimeoutMs` (default 600000 = 10 min; 0 disables)
  measures agent INACTIVITY — not total runtime. Liveness comes from **any file change in the
  workspace** (a VSCode file-watcher sees the agent's real work: code edits, generated files,
  in-workspace artifacts), plus artifact/result writes. So a long-but-active run survives
  indefinitely while a genuinely stalled agent still fails after the idle window. No progress-file
  or agent cooperation is needed — this is why hands-free runs never hit a command-approval prompt
  for a heartbeat. Caveat: a task that reads/thinks for longer than the timeout **without writing
  any file** can trip it — raise `taskTimeoutMs` for such runs.
- Manual recovery is still available (the IDE's "AI2AI: Mark Active Task Complete/Failed" command),
  and `cancel_task` cancels a task before the IDE picks it up.
- One task runs at a time per IDE; extra dispatches queue by priority then creation time.

## Crash / restart resilience (self-healing — don't hand-fix state)

- Every claim is stamped with `claimedBy` (window id / workspace / pid). If the claiming IDE
  window dies (crash, kill, PC reboot), the bridge's stale-claim sweep auto-fails the task
  ~1–2 min later with a `Swept: claiming window ... is gone` error — just re-dispatch. No more
  tasks stuck in `running` forever; no need to touch `~/.ai2ai` by hand.
- The bridge process self-exits within seconds when its parent (the MCP host) dies — no orphan
  `node` process to kill after a hard restart.
- Fresh session lost the taskId? `list_tasks { status?, sinceHours?, limit? }` lists recent
  tasks across every state with prompt previews — recover ids without the old transcript.
- Finished/cancelled task records and their artifacts are garbage-collected after **7 days** —
  pull artifacts you care about before then.
