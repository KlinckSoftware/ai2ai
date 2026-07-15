import * as path from "node:path";
import * as vscode from "vscode";
import { injectPrompt, type InjectResult, type ReportTargets } from "./inject";
import {
  claimTask,
  completeTask,
  findRunningTask,
  listQueuedTasks,
  resolveQueueRoot,
  resolveTarget,
} from "./queue";
import {
  collectArtifacts,
  deleteResultFile,
  ensureArtifactsDir,
  ensureResultsDir,
  parseResult,
  readResultFile,
  statResultFile,
  type ResultFileStat,
} from "./results";
import { artifactsDir as artifactsPathFor, resultFilePath as resultPathFor } from "./paths";
import type { Task } from "./types";

let activeTask: Task | null = null;
let pollTimer: NodeJS.Timeout | undefined;
let processing = false;

// Tracks the result file seen for the active task across poll ticks so we only
// complete once its size/mtime have settled (the agent finished writing).
let pendingResult: { id: string; stat: ResultFileStat } | null = null;

// A claim younger than this on activation is assumed to be our own claim
// interrupted by a window reload (openFolder), so we re-inject automatically.
const RESUME_INJECT_WINDOW_MS = 2 * 60 * 1000;

function autoCompleteEnabled(): boolean {
  return vscode.workspace.getConfiguration("ai2ai").get<boolean>("autoComplete", true);
}

/** Report targets for a task, or undefined when auto-complete is off or the
 *  mode is not "agent" (only agent mode reliably has a file-writing tool). */
function reportTargetsFor(root: string, task: Task): ReportTargets | undefined {
  if (!autoCompleteEnabled() || task.mode !== "agent") {
    return undefined;
  }
  return {
    resultFile: resultPathFor(root, task.id),
    artifactsFolder: artifactsPathFor(root, task.id),
  };
}

export function startWatcher(context: vscode.ExtensionContext): void {
  void ensureResultsDir(resolveQueueRoot());
  void resumeOrProcess();

  const config = vscode.workspace.getConfiguration("ai2ai");
  const interval = config.get<number>("pollIntervalMs", 2000);

  pollTimer = setInterval(() => {
    void poll();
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
        void poll();
      }, next);
    })
  );
}

/** One tick: auto-complete the active task if its result file landed, then try
 *  to claim the next queued task. */
async function poll(): Promise<void> {
  await checkActiveResult();
  await processQueue();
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
      config.get<boolean>("autoSubmit", false),
      reportTargetsFor(root, running)
    );
    showTaskNotification(running, result);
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
        config.get<boolean>("autoSubmit", false),
        reportTargetsFor(root, running)
      );
      showTaskNotification(running, result);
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
    pendingResult = null;

    const config = vscode.workspace.getConfiguration("ai2ai");

    if (config.get<boolean>("autoOpenWorkspace", true) && claimed.workspace) {
      const opened = await openWorkspace(claimed.workspace);
      if (opened) {
        // Window is reloading; resumeOrProcess() will re-inject after activation.
        return;
      }
    }

    const report = reportTargetsFor(root, claimed);
    if (report) {
      await ensureResultsDir(root);
      await ensureArtifactsDir(root, claimed.id);
    }

    const result = await injectPrompt(
      claimed.prompt,
      target,
      claimed.context,
      config.get<boolean>("autoSubmit", false),
      report
    );

    showTaskNotification(claimed, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(`AI2AI failed to process task: ${message}`);
  } finally {
    processing = false;
  }
}

let completing = false;

/**
 * When auto-complete is on, watch for the agent's result file and finish the
 * task from its contents — no popup to click, no summary to type. The file must
 * look identical across two ticks so we don't read a half-written file.
 */
async function checkActiveResult(): Promise<void> {
  if (completing || !activeTask || !autoCompleteEnabled() || activeTask.mode !== "agent") {
    return;
  }

  const root = resolveQueueRoot();
  const id = activeTask.id;
  const stat = await statResultFile(root, id);

  if (!stat) {
    pendingResult = null;
    return;
  }

  const stable =
    pendingResult?.id === id &&
    pendingResult.stat.size === stat.size &&
    pendingResult.stat.mtimeMs === stat.mtimeMs;

  if (!stable) {
    // First sighting (or still growing) — remember it and settle next tick.
    pendingResult = { id, stat };
    return;
  }

  completing = true;
  try {
    const content = await readResultFile(root, id);
    if (content === null || content.length === 0) {
      return; // Nothing usable yet; try again next tick
    }

    const task = activeTask;
    const { failed, summary, error } = parseResult(content);
    const artifacts = await collectArtifacts(root, id);
    await completeTask(root, task, summary, failed, error, artifacts);
    await deleteResultFile(root, id);

    activeTask = null;
    pendingResult = null;

    const shortId = id.slice(0, 8);
    const artifactNote = artifacts.length ? ` (${artifacts.length} artifact${artifacts.length > 1 ? "s" : ""})` : "";
    void vscode.window.showInformationMessage(
      failed
        ? `AI2AI task ${shortId} reported FAILED and was closed out.`
        : `AI2AI task ${shortId} auto-completed from the agent's result${artifactNote}.`
    );
  } finally {
    completing = false;
  }
}

function showTaskNotification(task: Task, inject: InjectResult): void {
  const id = task.id.slice(0, 8);
  const willAutoComplete = autoCompleteEnabled() && task.mode === "agent";

  const base = inject.submitted
    ? `AI2AI task ${id} sent to the agent.`
    : inject.chatOpened && inject.pasted
      ? `AI2AI task ${id} pasted into agent chat — click Send.`
      : `AI2AI task ${id}: prompt copied to clipboard — open agent chat, paste (Ctrl+V) and Send.`;

  // Auto-complete path: informational only, no buttons to babysit.
  if (willAutoComplete) {
    void vscode.window.showInformationMessage(
      `${base} It will auto-complete when the agent finishes.`
    );
    return;
  }

  // Manual path keeps the completion buttons.
  void vscode.window
    .showInformationMessage(`${base} Then mark it complete.`, "Mark Complete", "Mark Failed", "Copy Prompt Again")
    .then(async (action) => {
      if (action === "Mark Complete") {
        await vscode.commands.executeCommand("ai2ai.markComplete");
      } else if (action === "Mark Failed") {
        await vscode.commands.executeCommand("ai2ai.markFailed");
      } else if (action === "Copy Prompt Again") {
        await vscode.env.clipboard.writeText(task.prompt);
        void vscode.window.showInformationMessage("AI2AI: prompt copied.");
      }
    });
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
