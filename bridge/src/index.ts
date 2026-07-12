#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  cancelTask,
  dispatchTask,
  getTaskResult,
  getTaskStatus,
  listPending,
} from "./queue.js";

const server = new McpServer({
  name: "ai2ai-bridge",
  version: "0.1.0",
});

const contextSchema = z
  .object({
    files: z.array(z.string()).optional(),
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
      "Queue a coding task for Cursor Desktop or Antigravity IDE. The IDE extension picks it up and opens agent chat with the prompt prefilled. User clicks Send manually in v1.",
    inputSchema: dispatchSchema,
  },
  async (input) => {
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
              message: `Task queued for ${task.target}. Open the IDE and click Send when the prompt appears.`,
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
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
