# Skills

Claude Code **skills** are Markdown files (`SKILL.md`) with a short YAML frontmatter
(`name` + `description`) that teach Claude a specific workflow: when to use it, what
preconditions to check, and the exact tool-call sequence to follow. Claude loads a skill's
instructions on demand when the conversation matches its description.

## [ai2ai-dispatch/](ai2ai-dispatch/SKILL.md)

Teaches Claude how to dispatch a task to the `ai2ai` MCP bridge (see [../bridge](../bridge/README.md))
and drive it hands-free: opening the IDE workspace, dispatching, waiting for completion, and
reading back results or generated artifacts.

## Install

Copy the skill folder into your Claude Code skills directory:

```powershell
Copy-Item -Recurse "C:\path\to\ai2ai\skills\ai2ai-dispatch" "$HOME\.claude\skills\ai2ai-dispatch"
```

Claude Code picks up new skills automatically; no restart required for most changes.
