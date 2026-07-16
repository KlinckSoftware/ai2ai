# AI2AI

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

Dispatch coding tasks from **Claude Code** / **Claude Desktop** to a **Cursor** or
**Antigravity** IDE agent — so the work burns your IDE subscription, not paid API tokens.

## Architecture

```mermaid
flowchart LR
    A["Claude Code"] -- "MCP" --> B["bridge"]
    B -- "writes task" --> C[("~/.ai2ai queue")]
    C -- "watched by" --> D["IDE extension"]
    D -- "injects into" --> E["IDE agent\n(Cursor / Antigravity)"]
    E -- "result / artifacts" --> C
    C -- "read by" --> B
    B -- "MCP" --> A
```

Queue layout on disk (`~/.ai2ai/`): `inbox/{cursor,antigravity}/` (waiting), `running/`
(claimed), `outbox/` (done/failed), `cancelled/`, `results/` (summaries + artifacts),
`windows/` (per-window presence heartbeats). Task shape is defined in
[schemas/task.v1.json](schemas/task.v1.json).

## Components

| Component | What it is | Install |
|---|---|---|
| [bridge/](bridge/README.md) | Node/TS stdio MCP server; exposes dispatch/status/result tools and owns the queue | `cd bridge && npm install && npm run build` |
| [extension/](extension/README.md) | VS Code-style IDE extension that watches the queue and drives the IDE agent | `cd extension && npm install && npm run build`, then sideload into Cursor/Antigravity |
| [skills/ai2ai-dispatch/](skills/ai2ai-dispatch/SKILL.md) | Claude Code skill teaching the dispatch/wait/read-result flow | copy the folder to `~/.claude/skills/` |
| [schemas/](schemas/task.v1.json) | JSON Schema for the on-disk task protocol | reference only, no install |
| [config/](config) | Example configs for Claude Desktop, Claude Code CLI, Cursor, Antigravity | copy the matching example and edit the paths |

## Choose your path

**(a) Full setup — Claude Code + an IDE**

1. Build the bridge: see [bridge/README.md](bridge/README.md#install).
2. Register the MCP server in Claude Code or Claude Desktop: see
   [bridge/README.md](bridge/README.md#register-with-claude).
3. Build and install the extension in Cursor or Antigravity: see
   [extension/README.md](extension/README.md#install).
4. Copy [skills/ai2ai-dispatch/](skills/ai2ai-dispatch/SKILL.md) into `~/.claude/skills/` so
   Claude Code knows the dispatch protocol (see [skills/README.md](skills/README.md)).
5. Ask Claude to dispatch a task — it will call the MCP tools documented in
   [bridge/README.md](bridge/README.md#mcp-tools).

**(b) Bridge only** — you just want the MCP server (e.g. driving it from your own tooling):
see [bridge/README.md](bridge/README.md).

**(c) Extension only** — you already have another MCP client writing to the queue and just
need the IDE side: see [extension/README.md](extension/README.md).

## Security

The bridge injects arbitrary prompts into your IDE agent, and the queue lives on local disk
with no auth. Keep it **local-only** — never expose `~/.ai2ai` over a network share, sync it
to a shared drive, or bind the bridge to anything but stdio.

## Roadmap

- [ ] HTTP/WebSocket transport for lower latency
- [ ] Cursor hooks for automatic completion detection
- [ ] Stable auto-submit when the IDE exposes a public API
- [ ] Task routing rules (e.g. mobile -> Antigravity, web -> Cursor)

## License

Apache-2.0 - see [LICENSE](LICENSE). (c) 2026 Klinck Software LLC.
