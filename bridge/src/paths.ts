import { homedir } from "node:os";
import { join } from "node:path";

export const AI2AI_ROOT = join(homedir(), ".ai2ai");

export const INBOX_DIR = join(AI2AI_ROOT, "inbox");
export const RUNNING_DIR = join(AI2AI_ROOT, "running");
export const OUTBOX_DIR = join(AI2AI_ROOT, "outbox");
export const CANCELLED_DIR = join(AI2AI_ROOT, "cancelled");
// Agents write their completion summary here; the IDE extension watches it.
export const RESULTS_DIR = join(AI2AI_ROOT, "results");
// Per-window presence heartbeats written by the IDE extension.
export const WINDOWS_DIR = join(AI2AI_ROOT, "windows");

export function inboxForTarget(target: string): string {
  return join(INBOX_DIR, target);
}

export function taskFilePath(dir: string, id: string): string {
  return join(dir, `${id}.json`);
}
