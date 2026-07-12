export type TaskTarget = "cursor" | "antigravity";
export type TaskStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface TaskContext {
  files?: string[];
  branch?: string;
  notes?: string;
}

export interface TaskResult {
  summary: string;
  error?: string;
  completedAt: string;
}

export interface Task {
  id: string;
  target: TaskTarget;
  workspace?: string;
  prompt: string;
  context?: TaskContext;
  mode: "agent" | "ask" | "plan";
  priority: "low" | "normal" | "high";
  replyTo?: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  claimedAt?: string;
  result?: TaskResult;
}
