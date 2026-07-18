import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as vscode from "vscode";
import { windowFilePath, windowsDir } from "./paths";
import { resolveQueueRoot, resolveTarget } from "./queue";

const HEARTBEAT_MS = 5000;

// One id per window/session so multiple windows don't collide.
const windowId = `${process.pid}-${Math.abs(hashString(os.hostname() + process.pid))}`;

/** This window's stable id, used to claim tasks and to key windows/<id>.json. */
export function getWindowId(): string {
  return windowId;
}

function hashString(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  }
  return h;
}

async function writeHeartbeat(): Promise<void> {
  const root = resolveQueueRoot();
  const payload = {
    id: windowId,
    target: resolveTarget(),
    workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null,
    pid: process.pid,
    updatedAt: new Date().toISOString(),
  };
  try {
    await fs.mkdir(windowsDir(root), { recursive: true });
    const filePath = windowFilePath(root, windowId);
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    await fs.rename(tmpPath, filePath);
  } catch {
    // Non-fatal — presence is only an optimization for open_ide_workspace.
  }
}

async function removeHeartbeat(): Promise<void> {
  try {
    await fs.unlink(windowFilePath(resolveQueueRoot(), windowId));
  } catch {
    // already gone
  }
}

/** Publish this window's open folder as a heartbeat so the bridge can detect it. */
export function registerPresence(context: vscode.ExtensionContext): void {
  void writeHeartbeat();

  const timer = setInterval(() => {
    void writeHeartbeat();
  }, HEARTBEAT_MS);

  // Refresh immediately when the open folder changes.
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void writeHeartbeat();
    })
  );

  context.subscriptions.push({
    dispose: () => {
      clearInterval(timer);
      void removeHeartbeat();
    },
  });
}
