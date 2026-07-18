// NOTE: hand-synced duplicate of ../../extension/src/types.ts and schemas/task.v1.json — change all three together.
export type TaskTarget = "cursor" | "antigravity";
export type TaskStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type TaskMode = "agent" | "ask" | "plan";

export interface TaskContext {
  files?: string[];
  /** Absolute local paths of image files to attach; staged into the task workspace so the IDE agent can view them. */
  images?: string[];
  branch?: string;
  notes?: string;
}

/** Identifies which IDE window claimed a task, for stale-claim liveness checks. */
export interface TaskClaimedBy {
  windowId: string;
  workspaceRoot?: string;
  pid: number;
  /** Diagnostic only — liveness decisions key on window heartbeats, not pid. */
  pidStartTime: number;
}

export interface TaskResult {
  summary: string;
  error?: string;
  completedAt: string;
  /** Absolute paths of files the agent produced (e.g. generated images). */
  artifacts?: string[];
}

export interface Task {
  id: string;
  target: TaskTarget;
  workspace?: string;
  prompt: string;
  context?: TaskContext;
  mode: TaskMode;
  priority: "low" | "normal" | "high";
  replyTo?: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  claimedAt?: string;
  claimedBy?: TaskClaimedBy;
  result?: TaskResult;
}

export interface DispatchTaskInput {
  target: TaskTarget;
  prompt: string;
  workspace?: string;
  context?: TaskContext;
  mode?: TaskMode;
  priority?: "low" | "normal" | "high";
  replyTo?: string;
}
