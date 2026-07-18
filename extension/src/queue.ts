import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { getQueueRoot, inboxDir, outboxDir, runningDir, taskPath } from "./paths";
import { getWindowId } from "./presence";
import type { Task, TaskTarget } from "./types";

function currentWorkspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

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

/**
 * Write JSON so a reader never observes a half-written file: write to a
 * pid-scoped temp file in the same directory, then rename over the target
 * (rename is atomic on the same filesystem/volume).
 */
async function writeJsonAtomic(filePath: string, obj: unknown): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(obj, null, 2), "utf8");
  await fs.rename(tmpPath, filePath);
}

async function writeTask(dir: string, task: Task): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await writeJsonAtomic(taskPath(dir, task.id), task);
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
    claimedBy: {
      windowId: getWindowId(),
      workspaceRoot: currentWorkspaceRoot(),
      pid: process.pid,
      pidStartTime: Math.round(Date.now() - process.uptime() * 1000),
    },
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
  const running = taskPath(runningDir(root), task.id);
  const outbox = outboxDir(root);

  // Double-completion guard: if the running/ file is already gone, someone
  // else (a concurrent auto-complete tick, manual Mark Complete/Failed, or the
  // bridge's stale-claim sweep) already completed this task. Return the
  // existing outbox record quietly instead of clobbering it.
  try {
    await fs.access(running);
  } catch {
    const existing = await readTask(taskPath(outbox, task.id));
    if (existing) return existing;
  }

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

  await fs.mkdir(outbox, { recursive: true });

  try {
    await fs.unlink(running);
  } catch {
    // Race: file vanished between the access() check and unlink above —
    // already completed elsewhere. Report the existing outbox state if any.
    const existing = await readTask(taskPath(outbox, task.id));
    if (existing) return existing;
  }

  await writeTask(outbox, updated);
  return updated;
}

export async function findRunningTask(
  root: string,
  target: TaskTarget,
  id?: string,
  filter?: (task: Task) => boolean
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
      if (id && task.id !== id) {
        continue;
      }
      if (filter && !filter(task)) {
        continue;
      }
      return task;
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
