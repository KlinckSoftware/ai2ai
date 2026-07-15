import * as os from "node:os";
import * as path from "node:path";

export function getQueueRoot(override?: string): string {
  if (override && override.trim().length > 0) {
    return override;
  }
  return path.join(os.homedir(), ".ai2ai");
}

export function inboxDir(root: string, target: TaskTarget): string {
  return path.join(root, "inbox", target);
}

export function runningDir(root: string): string {
  return path.join(root, "running");
}

export function outboxDir(root: string): string {
  return path.join(root, "outbox");
}

export function resultsDir(root: string): string {
  return path.join(root, "results");
}

export function resultFilePath(root: string, id: string): string {
  return path.join(resultsDir(root), `${id}.result.md`);
}

/** Folder where the agent drops produced files (generated images, etc.). */
export function artifactsDir(root: string, id: string): string {
  return path.join(resultsDir(root), `${id}.artifacts`);
}

export function taskPath(dir: string, id: string): string {
  return path.join(dir, `${id}.json`);
}

type TaskTarget = import("./types").TaskTarget;
