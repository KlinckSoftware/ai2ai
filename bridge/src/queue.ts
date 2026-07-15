import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AI2AI_ROOT,
  CANCELLED_DIR,
  INBOX_DIR,
  OUTBOX_DIR,
  RESULTS_DIR,
  RUNNING_DIR,
  WINDOWS_DIR,
  inboxForTarget,
  taskFilePath,
} from "./paths.js";
import type { DispatchTaskInput, Task } from "./types.js";

async function ensureDirs(): Promise<void> {
  const dirs = [
    AI2AI_ROOT,
    INBOX_DIR,
    inboxForTarget("cursor"),
    inboxForTarget("antigravity"),
    RUNNING_DIR,
    OUTBOX_DIR,
    CANCELLED_DIR,
    RESULTS_DIR,
    WINDOWS_DIR,
  ];
  await Promise.all(dirs.map((d) => mkdir(d, { recursive: true })));
}

function now(): string {
  return new Date().toISOString();
}

async function readTaskFile(path: string): Promise<Task | null> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw) as Task;
  } catch {
    return null;
  }
}

async function writeTask(task: Task, dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(taskFilePath(dir, task.id), JSON.stringify(task, null, 2), "utf8");
}

async function findTaskFile(id: string): Promise<{ task: Task; path: string; dir: string } | null> {
  const searchDirs = [
    inboxForTarget("cursor"),
    inboxForTarget("antigravity"),
    RUNNING_DIR,
    OUTBOX_DIR,
    CANCELLED_DIR,
  ];

  for (const dir of searchDirs) {
    const path = taskFilePath(dir, id);
    const task = await readTaskFile(path);
    if (task) {
      return { task, path, dir };
    }
  }
  return null;
}

export async function dispatchTask(input: DispatchTaskInput): Promise<Task> {
  await ensureDirs();

  const task: Task = {
    id: randomUUID(),
    target: input.target,
    prompt: input.prompt,
    workspace: input.workspace,
    context: input.context,
    mode: input.mode ?? "agent",
    priority: input.priority ?? "normal",
    replyTo: input.replyTo,
    status: "queued",
    createdAt: now(),
    updatedAt: now(),
  };

  const dir = inboxForTarget(task.target);
  await writeTask(task, dir);
  return task;
}

export async function getTaskStatus(id: string): Promise<Task | null> {
  const found = await findTaskFile(id);
  return found?.task ?? null;
}

export async function getTaskResult(id: string): Promise<Task | null> {
  const found = await findTaskFile(id);
  if (!found) return null;
  if (found.task.status !== "done" && found.task.status !== "failed") {
    return { ...found.task };
  }
  return found.task;
}

export async function listPending(target?: "cursor" | "antigravity"): Promise<Task[]> {
  await ensureDirs();
  const dirs: string[] = [];

  if (target) {
    dirs.push(inboxForTarget(target), RUNNING_DIR);
  } else {
    dirs.push(inboxForTarget("cursor"), inboxForTarget("antigravity"), RUNNING_DIR);
  }

  const tasks: Task[] = [];
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const task = await readTaskFile(join(dir, entry));
      if (!task || (task.status !== "queued" && task.status !== "running")) continue;
      // running/ is shared between targets — respect the filter there too
      if (target && task.target !== target) continue;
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

async function moveTask(fromPath: string, toDir: string, task: Task): Promise<void> {
  await mkdir(toDir, { recursive: true });
  try {
    await rename(fromPath, taskFilePath(toDir, task.id));
  } catch {
    // Cross-device or already-moved: make sure the source copy is gone so
    // status lookups don't hit a stale file first.
    try {
      await unlink(fromPath);
    } catch {
      // Source already gone
    }
  }
  await writeTask(task, toDir);
}

export async function cancelTask(id: string): Promise<Task | null> {
  const found = await findTaskFile(id);
  if (!found) return null;
  if (found.task.status !== "queued") {
    throw new Error(`Cannot cancel task in status: ${found.task.status}`);
  }

  const updated: Task = {
    ...found.task,
    status: "cancelled",
    updatedAt: now(),
  };

  await moveTask(found.path, CANCELLED_DIR, updated);
  return updated;
}

export async function claimTask(id: string, target: "cursor" | "antigravity"): Promise<Task | null> {
  const inboxDir = inboxForTarget(target);
  const path = taskFilePath(inboxDir, id);
  const task = await readTaskFile(path);
  if (!task || task.status !== "queued") return null;

  const updated: Task = {
    ...task,
    status: "running",
    claimedAt: now(),
    updatedAt: now(),
  };

  await moveTask(path, RUNNING_DIR, updated);
  return updated;
}

export async function completeTask(
  id: string,
  summary: string,
  failed = false,
  error?: string
): Promise<Task | null> {
  const found = await findTaskFile(id);
  if (!found) return null;
  if (found.task.status !== "running") {
    throw new Error(`Cannot complete task in status: ${found.task.status}`);
  }

  const updated: Task = {
    ...found.task,
    status: failed ? "failed" : "done",
    updatedAt: now(),
    result: {
      summary,
      error,
      completedAt: now(),
    },
  };

  await moveTask(found.path, OUTBOX_DIR, updated);
  return updated;
}
