import * as path from "node:path";
import * as vscode from "vscode";
import { injectPrompt, type InjectResult } from "./inject";
import {
  claimTask,
  findRunningTask,
  listQueuedTasks,
  resolveQueueRoot,
  resolveTarget,
} from "./queue";
import type { Task } from "./types";

let activeTask: Task | null = null;
let pollTimer: NodeJS.Timeout | undefined;
let processing = false;

// A claim younger than this on activation is assumed to be our own claim
// interrupted by a window reload (openFolder), so we re-inject automatically.
const RESUME_INJECT_WINDOW_MS = 2 * 60 * 1000;

export function startWatcher(context: vscode.ExtensionContext): void {
  void resumeOrProcess();

  const config = vscode.workspace.getConfiguration("ai2ai");
  const interval = config.get<number>("pollIntervalMs", 2000);

  pollTimer = setInterval(() => {
    void processQueue();
  }, interval);

  context.subscriptions.push({
    dispose: () => {
      if (pollTimer) {
        clearInterval(pollTimer);
      }
    },
  });

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration("ai2ai.pollIntervalMs")) {
        return;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
      }
      const next = vscode.workspace.getConfiguration("ai2ai").get<number>("pollIntervalMs", 2000);
      pollTimer = setInterval(() => {
        void processQueue();
      }, next);
    })
  );
}

export function getActiveTask(): Task | null {
  return activeTask;
}

export function setActiveTask(task: Task | null): void {
  activeTask = task;
}

/**
 * On activation: adopt any task already in running/ for our target.
 * Handles the window reload caused by opening a task workspace — the claim
 * survived on disk but the in-memory state and pending inject were lost.
 */
async function resumeOrProcess(): Promise<void> {
  const root = resolveQueueRoot();
  const target = resolveTarget();
  const running = await findRunningTask(root, target);

  if (!running) {
    await processQueue();
    return;
  }

  activeTask = running;
  const claimedAgo = running.claimedAt ? Date.now() - Date.parse(running.claimedAt) : Infinity;

  if (claimedAgo < RESUME_INJECT_WINDOW_MS) {
    const config = vscode.workspace.getConfiguration("ai2ai");
    const result = await injectPrompt(
      running.prompt,
      target,
      running.context,
      config.get<boolean>("autoSubmit", false)
    );
    await showTaskNotification(running, result);
  } else {
    const action = await vscode.window.showInformationMessage(
      `AI2AI: task ${running.id.slice(0, 8)} is still running.`,
      "Re-inject Prompt",
      "Mark Complete",
      "Mark Failed"
    );
    if (action === "Re-inject Prompt") {
      const config = vscode.workspace.getConfiguration("ai2ai");
      const result = await injectPrompt(
        running.prompt,
        target,
        running.context,
        config.get<boolean>("autoSubmit", false)
      );
      await showTaskNotification(running, result);
    } else if (action === "Mark Complete") {
      await vscode.commands.executeCommand("ai2ai.markComplete");
    } else if (action === "Mark Failed") {
      await vscode.commands.executeCommand("ai2ai.markFailed");
    }
  }
}

export async function processQueue(): Promise<void> {
  if (processing) {
    return;
  }

  processing = true;
  try {
    const root = resolveQueueRoot();
    const target = resolveTarget();

    // Disk is the source of truth: if our remembered task was completed
    // elsewhere (another window, manual edit), unblock the queue.
    if (activeTask) {
      const still = await findRunningTask(root, target, activeTask.id);
      if (still) {
        return;
      }
      activeTask = null;
    }

    const queued = await listQueuedTasks(root, target);
    if (queued.length === 0) {
      return;
    }

    const claimed = await claimTask(root, queued[0]);
    if (!claimed) {
      // Another window won the claim race
      return;
    }
    activeTask = claimed;

    const config = vscode.workspace.getConfiguration("ai2ai");

    if (config.get<boolean>("autoOpenWorkspace", true) && claimed.workspace) {
      const opened = await openWorkspace(claimed.workspace);
      if (opened) {
        // Window is reloading; resumeOrProcess() will re-inject after activation.
        return;
      }
    }

    const result = await injectPrompt(
      claimed.prompt,
      target,
      claimed.context,
      config.get<boolean>("autoSubmit", false)
    );

    await showTaskNotification(claimed, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(`AI2AI failed to process task: ${message}`);
  } finally {
    processing = false;
  }
}

async function showTaskNotification(task: Task, inject: InjectResult): Promise<void> {
  const id = task.id.slice(0, 8);
  const message = inject.submitted
    ? `AI2AI task ${id} sent to the agent. Mark complete when it finishes.`
    : inject.chatOpened && inject.pasted
      ? `AI2AI task ready (${id}). Click Send in agent chat, then mark complete.`
      : `AI2AI task ${id}: prompt copied to clipboard — open agent chat, paste (Ctrl+V) and Send, then mark complete.`;

  const action = await vscode.window.showInformationMessage(
    message,
    "Mark Complete",
    "Mark Failed",
    "Copy Prompt Again"
  );

  if (action === "Mark Complete") {
    await vscode.commands.executeCommand("ai2ai.markComplete");
  } else if (action === "Mark Failed") {
    await vscode.commands.executeCommand("ai2ai.markFailed");
  } else if (action === "Copy Prompt Again") {
    await vscode.env.clipboard.writeText(task.prompt);
    void vscode.window.showInformationMessage("AI2AI: prompt copied.");
  }
}

function normalizePath(p: string): string {
  const normalized = path.normalize(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** Returns true when a same-window reload was triggered. */
async function openWorkspace(workspacePath: string): Promise<boolean> {
  const uri = vscode.Uri.file(workspacePath);
  const current = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  if (current && normalizePath(current) === normalizePath(workspacePath)) {
    return false;
  }

  const answer = await vscode.window.showInformationMessage(
    `AI2AI wants to open workspace: ${workspacePath}`,
    "Open",
    "Stay Here"
  );

  if (answer === "Open") {
    await vscode.commands.executeCommand("vscode.openFolder", uri, false);
    return true;
  }
  return false;
}

export async function refreshActiveTaskFromDisk(): Promise<void> {
  const root = resolveQueueRoot();
  activeTask = await findRunningTask(root, resolveTarget(), activeTask?.id);
}
