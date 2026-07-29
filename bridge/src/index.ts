#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { access, readFile, readdir, stat } from "node:fs/promises";
import { basename, extname, join, normalize } from "node:path";
import { z } from "zod";
import { RUNNING_DIR, WINDOWS_DIR } from "./paths.js";
import {
  cancelTask,
  dispatchTask,
  getTaskResult,
  getTaskStatus,
  listPending,
  listTasks,
  sweepStale,
} from "./queue.js";
import {
  MODEL_ALIASES,
  readCurrentModel,
  resolveModel,
  stateDbPath,
  writeModel,
} from "./model-pref.js";

// A window heartbeat is considered live if refreshed within this window.
const PRESENCE_FRESH_MS = 20_000;

function normalizePath(p: string): string {
  const cleaned = normalize(p).replace(new RegExp(`[\\\\/]+$`), "");
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

/** True if an IDE window for `target` is already open on `workspace` (fresh heartbeat). */
async function isWindowOpenOn(target: "cursor" | "antigravity", workspace: string): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir(WINDOWS_DIR);
  } catch {
    return false;
  }
  const want = normalizePath(workspace);
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const raw = await readFile(join(WINDOWS_DIR, entry), "utf8");
      const w = JSON.parse(raw) as {
        target?: string;
        workspaceRoot?: string | null;
        updatedAt?: string;
      };
      if (w.target !== target || !w.workspaceRoot) continue;
      if (normalizePath(w.workspaceRoot) !== want) continue;
      const age = Date.now() - Date.parse(w.updatedAt ?? "");
      if (Number.isFinite(age) && age < PRESENCE_FRESH_MS) {
        return true;
      }
    } catch {
      // Skip unreadable/stale entries
    }
  }
  return false;
}

/** Resolve the IDE CLI, preferring an env override, then the known Windows default. */
function resolveIdeCli(target: "cursor" | "antigravity"): string | null {
  const envKey = target === "antigravity" ? "AI2AI_ANTIGRAVITY_CLI" : "AI2AI_CURSOR_CLI";
  const override = process.env[envKey];
  if (override && existsSync(override)) {
    return override;
  }
  const localAppData = process.env.LOCALAPPDATA ?? "";
  if (target === "antigravity") {
    const def = join(localAppData, "Programs", "Antigravity IDE", "bin", "antigravity-ide.cmd");
    return existsSync(def) ? def : null;
  }
  const def = join(localAppData, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd");
  return existsSync(def) ? def : "cursor"; // fall back to PATH
}

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
};

// Guard against returning huge blobs inline (base64 ~1.33x the byte size).
const MAX_INLINE_BYTES = 12 * 1024 * 1024;

const server = new McpServer({
  name: "ai2ai-bridge",
  version: "0.1.0",
});

const contextSchema = z
  .object({
    files: z.array(z.string()).optional(),
    images: z
      .array(z.string())
      .optional()
      .describe(
        "Absolute local paths of image files to attach; they are staged into the task workspace so the IDE agent can view them"
      ),
    branch: z.string().optional(),
    notes: z.string().optional(),
  })
  .optional();

const dispatchSchema = z.object({
  target: z.enum(["cursor", "antigravity"]).describe("Which IDE should handle this task"),
  prompt: z.string().min(1).describe("The agent prompt to inject"),
  workspace: z.string().optional().describe("Absolute path to open before prompting"),
  mode: z.enum(["agent", "ask", "plan"]).optional().describe("Agent mode hint (default: agent)"),
  priority: z.enum(["low", "normal", "high"]).optional().describe("Task priority (default: normal)"),
  replyTo: z.string().optional().describe("Optional session id for correlation"),
  context: contextSchema.describe("Optional context for the IDE agent"),
});

server.registerTool(
  "dispatch_task",
  {
    description:
      "Queue a coding task for Cursor Desktop or Antigravity IDE. The IDE extension picks it up and submits it to the agent. Agent-mode tasks auto-complete: the agent writes its summary to a result file the extension watches, so no manual Send or Mark Complete is needed. Poll with wait_for_task, then read get_task_result.",
    inputSchema: dispatchSchema,
  },
  async (input) => {
    const images = input.context?.images ?? [];
    for (const imagePath of images) {
      const ext = extname(imagePath).toLowerCase();
      if (!(ext in IMAGE_MIME)) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ok: false,
                error: `Unsupported image extension "${ext || "(none)"}" for ${imagePath}. Supported: ${Object.keys(IMAGE_MIME).join(", ")}`,
              }),
            },
          ],
          isError: true,
        };
      }
      try {
        await access(imagePath);
      } catch {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ ok: false, error: `Image file not found: ${imagePath}` }),
            },
          ],
          isError: true,
        };
      }
    }

    const task = await dispatchTask(input);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              ok: true,
              taskId: task.id,
              status: task.status,
              target: task.target,
              message: `Task queued for ${task.target}. Make sure the IDE is open with the AI2AI extension running; it will submit the prompt and (in agent mode) auto-complete when the agent finishes.`,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  "open_ide_workspace",
  {
    description:
      "Open the target IDE (Antigravity or Cursor) at a folder so a dispatched task runs hands-free in that workspace. Call this with the current session's project folder BEFORE dispatch_task (pass the same path as dispatch_task's `workspace`). Opening/reusing the window on that folder makes the agent's writes in-workspace, which avoids Antigravity's out-of-workspace approval prompt. Give it a few seconds to open before dispatching.",
    inputSchema: z.object({
      target: z.enum(["cursor", "antigravity"]),
      workspace: z.string().min(1).describe("Absolute path to the folder to open"),
    }),
  },
  async ({ target, workspace }) => {
    if (!existsSync(workspace)) {
      return {
        content: [
          { type: "text" as const, text: JSON.stringify({ ok: false, error: `Workspace path does not exist: ${workspace}` }) },
        ],
        isError: true,
      };
    }

    // Skip launching if a live window is already open on this exact folder.
    if (await isWindowOpenOn(target, workspace)) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ok: true,
              target,
              workspace,
              alreadyOpen: true,
              message: `${target} is already open on ${workspace}. Dispatch now — no need to wait.`,
            }),
          },
        ],
      };
    }

    const cli = resolveIdeCli(target);
    if (!cli) {
      const envKey = target === "antigravity" ? "AI2AI_ANTIGRAVITY_CLI" : "AI2AI_CURSOR_CLI";
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ok: false,
              error: `Could not locate the ${target} CLI. Set ${envKey} to its full path.`,
            }),
          },
        ],
        isError: true,
      };
    }

    try {
      // Quote both paths so folders with spaces work; input is operator-supplied, not web content.
      const child = spawn(`"${cli}" "${workspace}"`, {
        shell: true,
        detached: true,
        stdio: "ignore",
      });
      child.unref();
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ok: false,
              error: error instanceof Error ? error.message : "Failed to launch IDE",
            }),
          },
        ],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            ok: true,
            target,
            workspace,
            message: `Opening ${target} at ${workspace}. Wait a few seconds for the window, then dispatch_task with workspace set to the same path.`,
          }),
        },
      ],
    };
  }
);

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Force-close all windows of the target IDE so its state.vscdb unlocks for writing. */
function killIde(target: "cursor" | "antigravity"): Promise<void> {
  return new Promise((resolve) => {
    let child;
    if (process.platform === "win32") {
      const image = target === "antigravity" ? "Antigravity IDE.exe" : "Cursor.exe";
      child = spawn("taskkill", ["/F", "/T", "/IM", image], { stdio: "ignore" });
    } else {
      const pat = target === "antigravity" ? "[Aa]ntigravity" : "[Cc]ursor";
      child = spawn("pkill", ["-f", pat], { stdio: "ignore" });
    }
    child.on("close", () => resolve());
    child.on("error", () => resolve()); // no matching process is fine
  });
}

/** Count running/ tasks for a target (guards set_model against killing a live run). */
async function countRunningFor(target: "cursor" | "antigravity"): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(RUNNING_DIR);
  } catch {
    return 0;
  }
  let n = 0;
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const raw = await readFile(join(RUNNING_DIR, entry), "utf8");
      const t = JSON.parse(raw) as { target?: string; status?: string };
      if (t.target === target && t.status === "running") n += 1;
    } catch {
      // skip unreadable
    }
  }
  return n;
}

server.registerTool(
  "set_model",
  {
    description:
      "Set which model the Antigravity agent uses for future tasks. Writes the IDE's persisted model preference, so it applies to the picker and every NEW conversation (model is per-conversation, set once, then inherited — not a per-dispatch setting). This CLOSES all Antigravity windows to write safely; call open_ide_workspace (or dispatch_task) afterward to relaunch. Antigravity only. Accepts a friendly id (e.g. \"gemini-3.6-flash-high\", \"claude-opus-4.6\"), a placeholder name (\"M71\"), or a raw enum number.",
    inputSchema: z.object({
      target: z.enum(["cursor", "antigravity"]).describe("Only 'antigravity' is supported"),
      model: z
        .string()
        .min(1)
        .describe(`One of: ${Object.keys(MODEL_ALIASES).join(", ")} (or an Mnn / raw enum number)`),
      force: z
        .boolean()
        .optional()
        .describe("Proceed even if a task is currently running for this target (it will be interrupted)"),
    }),
  },
  async ({ target, model, force }) => {
    const fail = (error: string) => ({
      content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error }) }],
      isError: true,
    });

    if (target !== "antigravity") {
      return fail(
        "set_model supports 'antigravity' only. Cursor stores its model selection differently and is not yet supported."
      );
    }

    const resolved = resolveModel(model);
    if (!resolved) {
      return fail(
        `Unknown model "${model}". Known ids: ${Object.keys(MODEL_ALIASES).join(", ")}. Or pass Mnn / a raw enum number.`
      );
    }

    const dbPath = stateDbPath();
    if (!dbPath) {
      return fail(
        "Could not locate Antigravity's state.vscdb (set AI2AI_ANTIGRAVITY_STATE_DB to its full path)."
      );
    }

    if (!force) {
      const running = await countRunningFor("antigravity");
      if (running > 0) {
        return fail(
          `${running} task(s) currently running for antigravity — closing the IDE now would interrupt them. Wait for them to finish, or pass force: true.`
        );
      }
    }

    const previous = readCurrentModel(dbPath);

    // The IDE locks the DB and rewrites its state on exit, so it must be closed
    // before the write. Kill it, then retry the write while the lock clears.
    await killIde("antigravity");

    let wrote = false;
    let lastErr = "";
    for (let attempt = 0; attempt < 12 && !wrote; attempt++) {
      await delay(attempt === 0 ? 1200 : 400);
      try {
        writeModel(dbPath, resolved.num);
        wrote = true;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }
    if (!wrote) {
      return fail(`Closed Antigravity but could not write the model preference: ${lastErr}`);
    }

    const verify = readCurrentModel(dbPath);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              ok: true,
              target: "antigravity",
              model: resolved.label,
              enum: resolved.num,
              previousEnum: previous,
              verified: verify === resolved.num,
              message:
                "Model set. Antigravity was closed to write it — call open_ide_workspace (or dispatch_task) to relaunch; the new model applies to every new conversation.",
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  "get_task_status",
  {
    description: "Get the current status of a dispatched task by id.",
    inputSchema: z.object({
      taskId: z.string().uuid(),
    }),
  },
  async ({ taskId }) => {
    const task = await getTaskStatus(taskId);
    if (!task) {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: "Task not found" }) }],
        isError: true,
      };
    }
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              ok: true,
              taskId: task.id,
              status: task.status,
              target: task.target,
              createdAt: task.createdAt,
              updatedAt: task.updatedAt,
              claimedAt: task.claimedAt,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  "get_task_result",
  {
    description:
      "Get the result summary of a task. Only returns a result once status is done or failed; otherwise returns the current status. Prefer wait_for_task to poll efficiently.",
    inputSchema: z.object({
      taskId: z.string().uuid(),
    }),
  },
  async ({ taskId }) => {
    const task = await getTaskResult(taskId);
    if (!task) {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: "Task not found" }) }],
        isError: true,
      };
    }
    if (task.status !== "done" && task.status !== "failed") {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ok: true,
              taskId: task.id,
              status: task.status,
              message: "Task is not finished yet.",
            }),
          },
        ],
      };
    }
    const artifacts = task.result?.artifacts ?? [];
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              ok: true,
              taskId: task.id,
              status: task.status,
              result: task.result,
              artifacts,
              artifactsHint:
                artifacts.length > 0
                  ? "The agent produced files (e.g. generated images). Each entry is an absolute path you can open with your file-reading tool, or call read_task_artifact to receive an image inline."
                  : undefined,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  "read_task_artifact",
  {
    description:
      "Return a file the IDE agent produced for a completed task (e.g. a Gemini-generated image). Images are returned inline so you can view them directly; other files are returned as base64 with their path. Omit `path` to get the first artifact.",
    inputSchema: z.object({
      taskId: z.string().uuid(),
      path: z
        .string()
        .optional()
        .describe("Absolute path of a specific artifact (must be one listed in the task result). Defaults to the first."),
    }),
  },
  async ({ taskId, path: requested }) => {
    const task = await getTaskResult(taskId);
    if (!task) {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: "Task not found" }) }],
        isError: true,
      };
    }

    const artifacts = task.result?.artifacts ?? [];
    if (artifacts.length === 0) {
      return {
        content: [
          { type: "text" as const, text: JSON.stringify({ ok: false, error: "Task has no artifacts" }) },
        ],
        isError: true,
      };
    }

    // Only serve a path the task actually reported — blocks path traversal.
    const target = requested ?? artifacts[0];
    if (!artifacts.includes(target)) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ ok: false, error: "Path is not an artifact of this task", artifacts }),
          },
        ],
        isError: true,
      };
    }

    let bytes: Buffer;
    try {
      const info = await stat(target);
      if (info.size > MAX_INLINE_BYTES) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ok: false,
                error: `Artifact is ${info.size} bytes, over the ${MAX_INLINE_BYTES}-byte inline limit. Open it by path instead.`,
                path: target,
              }),
            },
          ],
          isError: true,
        };
      }
      bytes = await readFile(target);
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ok: false,
              error: error instanceof Error ? error.message : "Read failed",
              path: target,
            }),
          },
        ],
        isError: true,
      };
    }

    const ext = extname(target).toLowerCase();
    const mime = IMAGE_MIME[ext];
    const base64 = bytes.toString("base64");

    if (mime && mime !== "image/svg+xml") {
      // Inline image the client can render directly.
      return {
        content: [
          { type: "text" as const, text: `Artifact ${basename(target)} (${mime}, ${bytes.length} bytes)` },
          { type: "image" as const, data: base64, mimeType: mime },
        ],
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            ok: true,
            path: target,
            name: basename(target),
            bytes: bytes.length,
            mimeType: mime ?? "application/octet-stream",
            base64,
          }),
        },
      ],
    };
  }
);

server.registerTool(
  "wait_for_task",
  {
    description:
      "Block until a task reaches done/failed/cancelled or the timeout expires (default 120s, max 600s). Returns the final task state, or the current state on timeout. Cheaper than repeated get_task_status calls.",
    inputSchema: z.object({
      taskId: z.string().uuid(),
      timeoutSeconds: z.number().int().min(1).max(600).optional(),
    }),
  },
  async ({ taskId, timeoutSeconds }) => {
    const deadline = Date.now() + (timeoutSeconds ?? 120) * 1000;
    let task = await getTaskStatus(taskId);

    while (task && task.status !== "done" && task.status !== "failed" && task.status !== "cancelled") {
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
      task = await getTaskStatus(taskId);
    }

    if (!task) {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: "Task not found" }) }],
        isError: true,
      };
    }

    const finished = task.status === "done" || task.status === "failed" || task.status === "cancelled";
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              ok: true,
              taskId: task.id,
              status: task.status,
              timedOut: !finished,
              result: task.result,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  "list_pending",
  {
    description: "List queued or running tasks, optionally filtered by target IDE.",
    inputSchema: z.object({
      target: z.enum(["cursor", "antigravity"]).optional(),
    }),
  },
  async ({ target }) => {
    await sweepStale();
    const tasks = await listPending(target);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              ok: true,
              count: tasks.length,
              tasks: tasks.map((t) => ({
                id: t.id,
                target: t.target,
                status: t.status,
                prompt: t.prompt.slice(0, 120),
                workspace: t.workspace,
                createdAt: t.createdAt,
              })),
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  "list_tasks",
  {
    description:
      "List recent tasks across every state (queued, running, done, failed, cancelled), newest first. Useful for a fresh session with no prior chat transcript to rediscover a taskId by prompt text or time instead of needing to already know it.",
    inputSchema: z.object({
      status: z
        .enum(["queued", "running", "done", "failed", "cancelled", "all"])
        .optional()
        .describe("Filter by status (default: all)"),
      sinceHours: z.number().optional().describe("Only include tasks created within this many hours (default: 24)"),
      limit: z.number().optional().describe("Max tasks to return (default: 20)"),
    }),
  },
  async ({ status, sinceHours, limit }) => {
    const tasks = await listTasks({ status, sinceHours, limit });
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              ok: true,
              count: tasks.length,
              tasks,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  "cancel_task",
  {
    description: "Cancel a queued task before the IDE picks it up.",
    inputSchema: z.object({
      taskId: z.string().uuid(),
    }),
  },
  async ({ taskId }) => {
    try {
      const task = await cancelTask(taskId);
      if (!task) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: "Task not found" }) }],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ ok: true, taskId: task.id, status: task.status }),
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ok: false,
              error: error instanceof Error ? error.message : "Cancel failed",
            }),
          },
        ],
        isError: true,
      };
    }
  }
);

async function main(): Promise<void> {
  await sweepStale({ force: true });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // The bridge is spawned as a child of the MCP host (Claude Code / Cursor /
  // Antigravity). If that parent dies without the child noticing (crash,
  // kill -9, forced restart), the stdio transport never fires a close event
  // on some platforms — poll parent liveness directly so we don't linger as
  // an orphan process holding stale claims.
  const parentPid = process.ppid;
  const parentLivenessTimer = setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch {
      process.exit(0);
    }
  }, 3000);
  parentLivenessTimer.unref();

  // Belt-and-suspenders: exit promptly if stdin closes (parent disconnected)
  // even on platforms/transports where the liveness poll above is redundant.
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("close", () => process.exit(0));

  const shutdown = (): void => {
    void Promise.race([
      server.close().catch(() => {
        // Ignore close errors — we're exiting regardless.
      }),
      new Promise<void>((resolve) => setTimeout(resolve, 1000)),
    ]).finally(() => process.exit(0));
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
