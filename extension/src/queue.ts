import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { getQueueRoot, inboxDir, outboxDir, runningDir, taskPath } from "./paths";
import type { Task, TaskTarget } from "./types";

function now(): string {
  return new Date().toISOString();
}

async function readTask(filePath: string): Promise<Task | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw) as Task;
  } catch {
    return null;
  }
}

async function writeTask(dir: string, task: Task): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(taskPath(dir, task.id), JSON.stringify(task, null, 2), "utf8");
}

export async function listQueuedTasks(root: string, target: TaskTarget): Promise<Task[]> {
  const dir = inboxDir(root, target);
  await fs.mkdir(dir, { recursive: true });

  const entries = await fs.readdir(dir);
  const tasks: Task[] = [];

  for (const entry of entries) {
    if (!entry.endsWith(".json")) {
      continue;
    }
    const task = await readTask(path.join(dir, entry));
    if (task?.status === "queued") {
      tasks.push(task);
    }
  }

  return tasks.sort(compareTasks);
}

const PRIORITY_ORDER: Record<Task["priority"], number> = { high: 0, normal: 1, low: 2 };

function compareTasks(a: Task, b: Task): number {
  const byPriority = PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
  return byPriority !== 0 ? byPriority : a.createdAt.localeCompare(b.createdAt);
}

export async function claimTask(root: string, task: Task): Promise<Task | null> {
  const from = taskPath(inboxDir(root, task.target), task.id);
  const updated: Task = {
    ...task,
    status: "running",
    claimedAt: now(),
    updatedAt: now(),
  };

  const running = runningDir(root);
  await fs.mkdir(running, { recursive: true });
  try {
    await fs.rename(from, taskPath(running, task.id));
  } catch {
    // Another IDE window claimed it first — skip quietly
    return null;
  }
  await writeTask(running, updated);
  return updated;
}

export async function completeTask(
  root: string,
  task: Task,
  summary: string,
  failed = false,
  error?: string,
  artifacts?: string[]
): Promise<Task> {
  const updated: Task = {
    ...task,
    status: failed ? "failed" : "done",
    updatedAt: now(),
    result: {
      summary,
      error,
      completedAt: now(),
      artifacts: artifacts && artifacts.length > 0 ? artifacts : undefined,
    },
  };

  const running = taskPath(runningDir(root), task.id);
  const outbox = outboxDir(root);
  await fs.mkdir(outbox, { recursive: true });

  try {
    await fs.unlink(running);
  } catch {
    // Task may not be in running if state was adjusted manually
  }

  await writeTask(outbox, updated);
  return updated;
}

export async function findRunningTask(
  root: string,
  target: TaskTarget,
  id?: string
): Promise<Task | null> {
  const dir = runningDir(root);
  try {
    const entries = await fs.readdir(dir);
    for (const entry of entries) {
      if (!entry.endsWith(".json")) {
        continue;
      }
      const task = await readTask(path.join(dir, entry));
      // running/ is shared between IDEs — only touch this instance's target
      if (!task || task.status !== "running" || task.target !== target) {
        continue;
      }
      if (!id || task.id === id) {
        return task;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveTarget(): TaskTarget {
  const config = vscode.workspace.getConfiguration("ai2ai");
  return config.get<TaskTarget>("target", "cursor");
}

export function resolveQueueRoot(): string {
  const config = vscode.workspace.getConfiguration("ai2ai");
  return getQueueRoot(config.get<string>("queueRoot"));
}
