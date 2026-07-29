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

/** Queue-root fallback for the agent's idle-heartbeat progress file (no workspace open). */
export function progressFilePath(root: string, id: string): string {
  return path.join(resultsDir(root), `${id}.progress`);
}

/** Folder where the agent drops produced files (generated images, etc.). */
export function artifactsDir(root: string, id: string): string {
  return path.join(resultsDir(root), `${id}.artifacts`);
}

// --- Workspace staging -----------------------------------------------------
// Antigravity prompts on any agent write OUTSIDE the open workspace, so for
// hands-free runs the agent writes into a folder INSIDE the workspace and the
// extension (which is not gated by the agent's approval system) relocates the
// output to ~/.ai2ai/results afterward.

/** Base staging folder inside a workspace (holds one subfolder per task). */
export function stagingBaseDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".ai2ai");
}

/** Per-task staging folder inside the workspace the agent is operating in. */
export function stagingRoot(workspaceRoot: string, id: string): string {
  return path.join(stagingBaseDir(workspaceRoot), id);
}

export function stagingResultFile(workspaceRoot: string, id: string): string {
  return path.join(stagingRoot(workspaceRoot, id), "result.md");
}

/** In-workspace staging sibling of the result file — the agent's idle-heartbeat file. */
export function stagingProgressFile(workspaceRoot: string, id: string): string {
  return path.join(stagingRoot(workspaceRoot, id), "progress");
}

export function stagingArtifactsDir(workspaceRoot: string, id: string): string {
  return path.join(stagingRoot(workspaceRoot, id), "artifacts");
}

/** Per-task staging folder for input images (copied in so the IDE agent can view them). */
export function stagingInputsDir(workspaceRoot: string, id: string): string {
  return path.join(stagingRoot(workspaceRoot, id), "inputs");
}

export function taskPath(dir: string, id: string): string {
  return path.join(dir, `${id}.json`);
}

/** Folder of per-window presence heartbeats, so the bridge can tell whether an
 *  IDE window is already open on a given workspace before launching a new one. */
export function windowsDir(root: string): string {
  return path.join(root, "windows");
}

export function windowFilePath(root: string, id: string): string {
  return path.join(windowsDir(root), `${id}.json`);
}

type TaskTarget = import("./types").TaskTarget;
