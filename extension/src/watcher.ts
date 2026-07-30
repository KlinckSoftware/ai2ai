import * as fs from "node:fs/promises";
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
import { getWindowId } from "./presence";
import {
  cleanupStaging,
  collectArtifacts,
  deleteResultFile,
  ensureReportDirs,
  ensureResultsDir,
  parseResult,
  readTextFile,
  relocateStagedArtifacts,
  statFile,
  type ResultFileStat,
} from "./results";
import {
  artifactsDir as artifactsPathFor,
  resultFilePath as resultPathFor,
  stagingArtifactsDir,
  stagingBaseDir,
  stagingInputsDir,
  stagingResultFile,
} from "./paths";
import type { Task } from "./types";

// Where the agent was told to write for the current active task, so completion
// knows whether to relocate from an in-workspace staging folder.
interface ActiveReport {
  id: string;
  resultFile: string;
  artifactsFolder: string;
  staged: boolean;
  workspaceRoot?: string;
}

let activeTask: Task | null = null;
let activeReport: ActiveReport | null = null;
let pollTimer: NodeJS.Timeout | undefined;
let processing = false;

// Last time any file changed in the workspace (agent activity heartbeat).
// Bumped by the FileSystemWatcher in startWatcher; read by checkActiveTimeout so
// a long-but-active run never times out. 0 until the first change is seen.
let lastWorkspaceActivity = 0;

// Tracks the result file seen for the active task across poll ticks so we only
// complete once its size/mtime have settled (the agent finished writing).
let pendingResult: { id: string; stat: ResultFileStat } | null = null;

// A claim younger than this on activation is assumed to be our own claim
// interrupted by a window reload (openFolder), so we re-inject automatically.
const RESUME_INJECT_WINDOW_MS = 2 * 60 * 1000;

function autoCompleteEnabled(): boolean {
  return vscode.workspace.getConfiguration("ai2ai").get<boolean>("autoComplete", true);
}

function currentWorkspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/**
 * Decide where the agent should write for a task and record it in `activeReport`.
 * Prefers an in-workspace staging folder (agent writes there without an approval
 * prompt); falls back to ~/.ai2ai when no workspace is open (may prompt).
 * Returns undefined when auto-complete is off or the mode is not "agent".
 */
function reportTargetsFor(root: string, task: Task): ReportTargets | undefined {
  if (!autoCompleteEnabled() || task.mode !== "agent") {
    activeReport = null;
    return undefined;
  }

  const wsRoot = currentWorkspaceRoot();
  if (wsRoot) {
    activeReport = {
      id: task.id,
      resultFile: stagingResultFile(wsRoot, task.id),
      artifactsFolder: stagingArtifactsDir(wsRoot, task.id),
      staged: true,
      workspaceRoot: wsRoot,
    };
  } else {
    activeReport = {
      id: task.id,
      resultFile: resultPathFor(root, task.id),
      artifactsFolder: artifactsPathFor(root, task.id),
      staged: false,
    };
  }

  return {
    resultFile: activeReport.resultFile,
    artifactsFolder: activeReport.artifactsFolder,
  };
}

/**
 * Copy the task's requested images into the in-workspace staging inputs/ folder and
 * return `@<workspace-relative path>` references for the injected prompt. A source
 * file that fails to copy is skipped (not fatal) and reported as unavailable instead.
 * Basename collisions get a numeric prefix (`1-`, `2-`, ...) on the second and later
 * occurrence only.
 */
async function stageImages(wsRoot: string, taskId: string, images: string[]): Promise<string[]> {
  const inputsDir = stagingInputsDir(wsRoot, taskId);
  await fs.mkdir(inputsDir, { recursive: true });

  const refs: string[] = [];
  const seenCount = new Map<string, number>();
  for (const src of images) {
    const base = path.basename(src);
    const count = seenCount.get(base) ?? 0;
    seenCount.set(base, count + 1);
    const destName = count === 0 ? base : `${count}-${base}`;
    const dest = path.join(inputsDir, destName);
    try {
      await fs.copyFile(src, dest);
      const rel = path.relative(wsRoot, dest).split(path.sep).join("/");
      refs.push(`@${rel}`);
    } catch {
      refs.push(`(unavailable: ${base})`);
    }
  }
  return refs;
}

/**
 * Build the `@path` references threaded into the injected prompt for a task's
 * requested images. Stages them into the workspace when one is open (so the IDE
 * agent's file viewer can load them without an approval prompt); otherwise falls
 * back to referencing the original absolute path directly (degraded mode — may
 * trigger the IDE's out-of-workspace approval).
 */
async function buildImageRefs(
  wsRoot: string | undefined,
  taskId: string,
  images: string[] | undefined
): Promise<string[] | undefined> {
  if (!images || images.length === 0) {
    return undefined;
  }
  if (!wsRoot) {
    return images.map((img) => `@${img}`);
  }
  return stageImages(wsRoot, taskId, images);
}

export function startWatcher(context: vscode.ExtensionContext): void {
  void ensureResultsDir(resolveQueueRoot());
  void resumeOrProcess();

  const config = vscode.workspace.getConfiguration("ai2ai");
  const interval = config.get<number>("pollIntervalMs", 2000);

  // Liveness heartbeat: any file the agent touches in the workspace bumps this
  // timestamp, so the idle timeout measures silence against the agent's REAL
  // work (code edits, generated files) — no cooperation or progress-file needed.
  // VSCode's watcher already excludes node_modules/.git via files.watcherExclude.
  const fsWatcher = vscode.workspace.createFileSystemWatcher("**/*");
  const bump = (): void => {
    lastWorkspaceActivity = Date.now();
  };
  fsWatcher.onDidChange(bump);
  fsWatcher.onDidCreate(bump);
  fsWatcher.onDidDelete(bump);
  context.subscriptions.push(fsWatcher);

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

let lastSweepAt = 0;
const SWEEP_INTERVAL_MS = 30_000;

/** One tick: auto-complete the active task if its result file landed, fail it if
 *  it has stalled past the timeout, sweep orphan staging, then claim the next task. */
async function poll(): Promise<void> {
  await checkActiveResult();
  await checkActiveTimeout();
  await sweepOrphanStaging();
  await processQueue();
}

/**
 * Remove leftover in-workspace staging folders (`<workspace>/.ai2ai/<taskId>/`) whose
 * task is neither the active one nor currently running — e.g. an agent that wrote its
 * output after a timeout-fail, or a crash leftover. Throttled so we don't stat the repo
 * every tick.
 */
async function sweepOrphanStaging(): Promise<void> {
  if (Date.now() - lastSweepAt < SWEEP_INTERVAL_MS) {
    return;
  }
  lastSweepAt = Date.now();

  const wsRoot = currentWorkspaceRoot();
  if (!wsRoot) {
    return;
  }

  const baseDir = stagingBaseDir(wsRoot);
  const entries = await fs
    .readdir(baseDir, { withFileTypes: true })
    .catch(() => [] as import("node:fs").Dirent[]);
  if (entries.length === 0) {
    return; // no staging base dir — nothing to sweep
  }

  const root = resolveQueueRoot();
  const target = resolveTarget();
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const id = entry.name;
    // Only touch our own task-id (UUID) folders, never other .ai2ai contents.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      continue;
    }
    if (activeTask?.id === id) {
      continue; // in-flight for this window
    }
    // Skip anything still claimed (possibly by another window on the same folder).
    if (await findRunningTask(root, target, id)) {
      continue;
    }
    await cleanupStaging(wsRoot, id);
  }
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
 *
 * Workspace-aware: a running task claimed by a DIFFERENT window/workspace
 * (per claimedBy) is never adopted here — it's left alone for the bridge's
 * stale-claim sweep to resolve, so two windows never fight over one task.
 * A legacy task (no claimedBy, from before this field existed) is still
 * surfaced, but only via the confirmation dialog, never silently re-injected.
 *
 * Matching must include the TASK's own workspace, not just claimedBy: the
 * normal resume flow is claim → openWorkspace() → window reload, which gives
 * this window a new pid/windowId and a different workspace than the one the
 * claim was stamped in. Paths compare case-insensitively (Windows drive
 * letters arrive as both "c:\" and "C:\").
 */
function samePath(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return normalizePath(a).toLowerCase() === normalizePath(b).toLowerCase();
}

async function resumeOrProcess(): Promise<void> {
  const root = resolveQueueRoot();
  const target = resolveTarget();
  const wsRoot = currentWorkspaceRoot();
  const myWindowId = getWindowId();

  const running = await findRunningTask(root, target, undefined, (task) => {
    if (!task.claimedBy) return true; // legacy — surfaced via dialog only, below
    return (
      task.claimedBy.windowId === myWindowId ||
      samePath(task.claimedBy.workspaceRoot, wsRoot) ||
      samePath(task.workspace, wsRoot)
    );
  });

  if (!running) {
    await processQueue();
    return;
  }

  activeTask = running;
  const claimedAgo = running.claimedAt ? Date.now() - Date.parse(running.claimedAt) : Infinity;

  if (running.claimedBy && claimedAgo < RESUME_INJECT_WINDOW_MS) {
    const config = vscode.workspace.getConfiguration("ai2ai");
    const report = reportTargetsFor(root, running);
    if (report) {
      await ensureReportDirs(report.resultFile, report.artifactsFolder);
    }
    const imageRefs = await buildImageRefs(wsRoot, running.id, running.context?.images);
    const result = await injectPrompt(
      running.prompt,
      target,
      running.context,
      config.get<boolean>("autoSubmit", false),
      report,
      imageRefs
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
      const report = reportTargetsFor(root, running);
      if (report) {
        await ensureReportDirs(report.resultFile, report.artifactsFolder);
      }
      const imageRefs = await buildImageRefs(wsRoot, running.id, running.context?.images);
      const result = await injectPrompt(
        running.prompt,
        target,
        running.context,
        config.get<boolean>("autoSubmit", false),
        report,
        imageRefs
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
      activeReport = null;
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
      await ensureReportDirs(report.resultFile, report.artifactsFolder);
    }

    const imageRefs = await buildImageRefs(currentWorkspaceRoot(), claimed.id, claimed.context?.images);
    const result = await injectPrompt(
      claimed.prompt,
      target,
      claimed.context,
      config.get<boolean>("autoSubmit", false),
      report,
      imageRefs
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
 * Relocate (staged) or collect (~/.ai2ai) a task's artifacts and clean up its
 * result/staging files. Returns the final absolute artifact paths. Used by both
 * the auto-complete path and manual Mark Complete/Failed, so a staged task's
 * artifacts are captured either way.
 */
async function harvestArtifacts(root: string, taskId: string): Promise<string[]> {
  const report = activeReport?.id === taskId ? activeReport : null;
  if (report?.staged && report.workspaceRoot) {
    const artifacts = await relocateStagedArtifacts(root, report.workspaceRoot, taskId);
    await cleanupStaging(report.workspaceRoot, taskId);
    return artifacts;
  }
  const artifacts = await collectArtifacts(root, taskId);
  await deleteResultFile(root, taskId);
  return artifacts;
}

/**
 * Finish a task from an externally-supplied summary (manual Mark Complete/Failed):
 * harvest its artifacts (including staged ones), write the result, clear active
 * state if it was the active task, and advance the queue.
 */
export async function finalizeActiveTask(
  task: Task,
  summary: string,
  failed: boolean,
  error?: string
): Promise<void> {
  if (completing) {
    return;
  }
  completing = true;
  try {
    const root = resolveQueueRoot();
    const artifacts = await harvestArtifacts(root, task.id);
    await completeTask(root, task, summary, failed, error, artifacts);
    if (activeTask?.id === task.id) {
      activeTask = null;
      activeReport = null;
      pendingResult = null;
    }
  } finally {
    completing = false;
  }
  await processQueue();
}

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
  const report = activeReport?.id === id ? activeReport : null;
  // Poll wherever the agent was told to write (in-workspace staging, or ~/.ai2ai).
  const resultFile = report?.resultFile ?? resultPathFor(root, id);
  const stat = await statFile(resultFile);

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
    const content = await readTextFile(resultFile);
    if (content === null || content.length === 0) {
      return; // Nothing usable yet; try again next tick
    }

    const task = activeTask;
    const { failed, summary, error } = parseResult(content);

    const artifacts = await harvestArtifacts(root, id);
    await completeTask(root, task, summary, failed, error, artifacts);

    activeTask = null;
    activeReport = null;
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

/**
 * Best-effort mtime lookup: a file's mtimeMs, or a directory's newest-entry
 * mtimeMs (one level deep — enough to notice new/updated artifacts). Missing
 * path or unreadable entry → undefined, never throws.
 */
async function latestMtime(p: string): Promise<number | undefined> {
  try {
    const s = await fs.stat(p);
    if (s.isFile()) {
      return s.mtimeMs;
    }
    if (s.isDirectory()) {
      const entries = await fs.readdir(p, { withFileTypes: true });
      let newest: number | undefined;
      for (const entry of entries) {
        try {
          const entryStat = await fs.stat(path.join(p, entry.name));
          if (newest === undefined || entryStat.mtimeMs > newest) {
            newest = entryStat.mtimeMs;
          }
        } catch {
          // Entry vanished mid-scan — skip
        }
      }
      return newest;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fail the active task if the agent has been IDLE past ai2ai.taskTimeoutMs —
 * covers a stalled agent or a closed IDE that would otherwise leave the task
 * stuck in running/ forever. Idle is measured from the most recent of: the
 * claim timestamp, any workspace file change (the agent's real work), artifact
 * writes, or the result file — so a long-but-active agent run survives, while a
 * genuinely stalled one still fails.
 */
async function checkActiveTimeout(): Promise<void> {
  if (completing || !activeTask || !autoCompleteEnabled() || activeTask.mode !== "agent") {
    return;
  }

  const timeoutMs = vscode.workspace.getConfiguration("ai2ai").get<number>("taskTimeoutMs", 600000);
  if (!timeoutMs || timeoutMs <= 0) {
    return; // disabled
  }

  const claimedAt = activeTask.claimedAt ? Date.parse(activeTask.claimedAt) : NaN;
  if (!Number.isFinite(claimedAt)) {
    return;
  }

  const root = resolveQueueRoot();
  const id = activeTask.id;
  const report = activeReport?.id === id ? activeReport : null;
  const resultFile = report?.resultFile ?? resultPathFor(root, id);
  const artifactsFolder = report?.artifactsFolder ?? artifactsPathFor(root, id);

  const [artifactsMtime, resultMtime] = await Promise.all([
    latestMtime(artifactsFolder),
    latestMtime(resultFile),
  ]);
  // Liveness = the most recent of: claim time, any workspace file change (the
  // agent's real work, via the FileSystemWatcher), artifact writes, or the
  // result file. So an actively-working agent never trips the idle timeout.
  const lastActivity = Math.max(
    claimedAt,
    lastWorkspaceActivity,
    artifactsMtime ?? 0,
    resultMtime ?? 0
  );

  const idleMs = Date.now() - lastActivity;
  if (idleMs < timeoutMs) {
    return;
  }

  completing = true;
  try {
    const task = activeTask;
    const idleSeconds = Math.round(idleMs / 1000);
    const timeoutSeconds = Math.round(timeoutMs / 1000);
    const artifacts = await harvestArtifacts(root, id);
    await completeTask(
      root,
      task,
      "Task timed out",
      true,
      `No agent activity for ${idleSeconds}s (timeout ${timeoutSeconds}s): no workspace file changes, artifact, or result writes. The agent likely stalled or the run was abandoned. Re-dispatch if needed.`,
      artifacts
    );

    activeTask = null;
    activeReport = null;
    pendingResult = null;

    void vscode.window.showWarningMessage(
      `AI2AI task ${id.slice(0, 8)} timed out after ${idleSeconds}s of inactivity and was marked failed.`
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

/**
 * Returns true when a same-window reload was triggered.
 *
 * Opens without asking: dispatching a task to this workspace IS the consent
 * (ai2ai.autoOpenWorkspace=false is the opt-out, checked by the caller).
 * The old Open/Stay Here prompt blocked hands-free operation and got
 * re-triggered by every poll tick, stacking duplicate toasts.
 */
async function openWorkspace(workspacePath: string): Promise<boolean> {
  const uri = vscode.Uri.file(workspacePath);
  const current = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  if (current && normalizePath(current) === normalizePath(workspacePath)) {
    return false;
  }

  void vscode.window.showInformationMessage(`AI2AI: opening task workspace ${workspacePath}`);
  await vscode.commands.executeCommand("vscode.openFolder", uri, false);
  return true;
}

export async function refreshActiveTaskFromDisk(): Promise<void> {
  const root = resolveQueueRoot();
  activeTask = await findRunningTask(root, resolveTarget(), activeTask?.id);
}
