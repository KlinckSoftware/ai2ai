import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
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

/**
 * Write JSON so a reader never observes a half-written file: write to a
 * pid-scoped temp file in the same directory, then rename over the target
 * (rename is atomic on the same filesystem/volume).
 */
async function writeJsonAtomic(filePath: string, obj: unknown): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  await writeFile(tmpPath, JSON.stringify(obj, null, 2), "utf8");
  await rename(tmpPath, filePath);
}

async function writeTask(task: Task, dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeJsonAtomic(taskFilePath(dir, task.id), task);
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

export type ListTasksStatus = Task["status"] | "all";

export interface ListTasksOptions {
  status?: ListTasksStatus;
  sinceHours?: number;
  limit?: number;
}

export interface TaskSummary {
  id: string;
  target: Task["target"];
  status: Task["status"];
  promptPreview: string;
  createdAt: string;
  claimedAt?: string;
  completedAt?: string;
  workspace?: string;
}

function promptPreview(prompt: string): string {
  return prompt.replace(/\s+/g, " ").trim().slice(0, 100);
}

/**
 * List recent tasks across every state (queued/running/done/failed/cancelled)
 * so a fresh session — with no prior chat transcript — can rediscover task
 * ids by prompt/time instead of needing to already know them.
 */
export async function listTasks(opts: ListTasksOptions = {}): Promise<TaskSummary[]> {
  await ensureDirs();
  const status = opts.status ?? "all";
  const sinceHours = opts.sinceHours ?? 24;
  const limit = opts.limit ?? 20;
  const cutoff = Date.now() - sinceHours * 60 * 60 * 1000;

  const dirs = [
    inboxForTarget("cursor"),
    inboxForTarget("antigravity"),
    RUNNING_DIR,
    OUTBOX_DIR,
    CANCELLED_DIR,
  ];

  const summaries: TaskSummary[] = [];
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
      if (!task) continue;
      if (status !== "all" && task.status !== status) continue;
      const createdMs = Date.parse(task.createdAt);
      if (Number.isFinite(createdMs) && createdMs < cutoff) continue;

      summaries.push({
        id: task.id,
        target: task.target,
        status: task.status,
        promptPreview: promptPreview(task.prompt),
        createdAt: task.createdAt,
        claimedAt: task.claimedAt,
        completedAt: task.result?.completedAt,
        workspace: task.workspace,
      });
    }
  }

  summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return summaries.slice(0, limit);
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

  // Double-completion guard: verify the running/ file is still there right
  // before we move it. If it's gone, a concurrent caller (the extension, or
  // sweepStale) already completed this task — return that state quietly
  // instead of throwing or clobbering it.
  try {
    await access(found.path);
  } catch {
    const refound = await findTaskFile(id);
    return refound?.task ?? found.task;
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

// --- Stale-claim sweep -------------------------------------------------------
// A claiming IDE window can die (crash, forced restart, kill -9) without ever
// releasing its running/ task. This sweep detects orphaned claims via the
// window heartbeat files in windows/ and fails them so they don't sit stuck
// forever, plus prunes stale heartbeat files themselves.

const RUNNING_GRACE_MS = 60_000; // don't touch a claim younger than this
const HEARTBEAT_FRESH_MS = 60_000; // a window heartbeat this fresh means "alive"
const LEGACY_DEAD_MS = 600_000; // legacy (no claimedBy) claims need a longer grace

async function readWindowHeartbeat(windowId: string): Promise<{ updatedAt?: string } | null> {
  try {
    const raw = await readFile(join(WINDOWS_DIR, `${windowId}.json`), "utf8");
    return JSON.parse(raw) as { updatedAt?: string };
  } catch {
    return null;
  }
}

function isFresh(updatedAt: string | undefined): boolean {
  const age = Date.now() - Date.parse(updatedAt ?? "");
  return Number.isFinite(age) && age < HEARTBEAT_FRESH_MS;
}

async function isWindowAlive(windowId: string): Promise<boolean> {
  const heartbeat = await readWindowHeartbeat(windowId);
  return heartbeat !== null && isFresh(heartbeat.updatedAt);
}

/** True if any window heartbeat for `target` is still fresh (legacy-claim fallback). */
async function isTargetWindowAlive(target: string): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir(WINDOWS_DIR);
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const raw = await readFile(join(WINDOWS_DIR, entry), "utf8");
      const w = JSON.parse(raw) as { target?: string; updatedAt?: string };
      if (w.target === target && isFresh(w.updatedAt)) return true;
    } catch {
      // Skip unreadable entry
    }
  }
  return false;
}

/** Delete window heartbeat files that are no longer fresh (owner rewrites every 5s if alive). */
async function purgeStaleWindows(): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(WINDOWS_DIR);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const filePath = join(WINDOWS_DIR, entry);
    try {
      const raw = await readFile(filePath, "utf8");
      const w = JSON.parse(raw) as { updatedAt?: string };
      if (isFresh(w.updatedAt)) continue;
    } catch {
      // Unreadable/corrupt — fall through and remove it too
    }
    await unlink(filePath).catch(() => undefined);
  }
}

async function sweepRunningTasks(): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(RUNNING_DIR);
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const filePath = join(RUNNING_DIR, entry);
    const task = await readTaskFile(filePath);
    if (!task || task.status !== "running") continue;

    const claimedAgo = task.claimedAt ? Date.now() - Date.parse(task.claimedAt) : 0;
    if (!Number.isFinite(claimedAgo) || claimedAgo < RUNNING_GRACE_MS) continue;

    let dead: boolean;
    if (task.claimedBy?.windowId) {
      dead = !(await isWindowAlive(task.claimedBy.windowId));
    } else {
      dead = claimedAgo > LEGACY_DEAD_MS && !(await isTargetWindowAlive(task.target));
    }
    if (!dead) continue;

    const pid = task.claimedBy?.pid ?? "unknown";
    const workspace = task.claimedBy?.workspaceRoot ?? task.workspace ?? "unknown";
    const errorMessage = `Swept: claiming window (pid ${pid}, workspace ${workspace}) is gone — task orphaned by crash/restart. Re-dispatch if still needed.`;
    const updated: Task = {
      ...task,
      status: "failed",
      updatedAt: now(),
      result: {
        summary: "Task failed",
        error: errorMessage,
        completedAt: now(),
      },
    };

    try {
      await moveTask(filePath, OUTBOX_DIR, updated);
    } catch {
      // Best-effort — leave it for the next sweep pass.
    }
  }
}

// --- Retention GC -----------------------------------------------------------
// Finished/cancelled task records and their result artifacts accumulate
// forever otherwise; prune anything old enough that nobody is still going to
// ask about it.

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

async function gcOldTasks(): Promise<void> {
  for (const dir of [OUTBOX_DIR, CANCELLED_DIR]) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const filePath = join(dir, entry);
      let mtimeMs: number;
      try {
        mtimeMs = (await stat(filePath)).mtimeMs;
      } catch {
        continue;
      }
      if (Date.now() - mtimeMs < RETENTION_MS) continue;

      const id = entry.slice(0, -".json".length);
      await unlink(filePath).catch(() => undefined);
      await unlink(join(RESULTS_DIR, `${id}.result.md`)).catch(() => undefined);
      await rm(join(RESULTS_DIR, `${id}.artifacts`), { recursive: true, force: true }).catch(
        () => undefined
      );
    }
  }
}

let lastSweepAt = 0;
const SWEEP_THROTTLE_MS = 30_000;

/**
 * Fail running tasks whose claiming window has gone dark, prune stale window
 * heartbeats, and garbage-collect old finished/cancelled task records. Safe to
 * call often — throttled to once per SWEEP_THROTTLE_MS unless `force` is set
 * (used for the startup call).
 */
export async function sweepStale(opts?: { force?: boolean }): Promise<void> {
  if (!opts?.force && Date.now() - lastSweepAt < SWEEP_THROTTLE_MS) {
    return;
  }
  lastSweepAt = Date.now();

  await ensureDirs();
  await sweepRunningTasks();
  await purgeStaleWindows();
  await gcOldTasks();
}
