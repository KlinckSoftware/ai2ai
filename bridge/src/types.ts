export type TaskTarget = "cursor" | "antigravity";
export type TaskStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type TaskMode = "agent" | "ask" | "plan";

export interface TaskContext {
  files?: string[];
  branch?: string;
  notes?: string;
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
