import * as vscode from "vscode";
import { completeTask, findRunningTask, resolveQueueRoot, resolveTarget } from "./queue";
import { collectArtifacts } from "./results";
import { registerPresence } from "./presence";
import { getActiveTask, processQueue, refreshActiveTaskFromDisk, setActiveTask, startWatcher } from "./watcher";

export function activate(context: vscode.ExtensionContext): void {
  startWatcher(context);
  registerPresence(context);

  context.subscriptions.push(
    vscode.commands.registerCommand("ai2ai.processNow", async () => {
      await processQueue();
    }),

    vscode.commands.registerCommand("ai2ai.showActiveTask", async () => {
      await refreshActiveTaskFromDisk();
      const task = getActiveTask() ?? (await findRunningTask(resolveQueueRoot(), resolveTarget()));
      if (!task) {
        void vscode.window.showInformationMessage("AI2AI: No active task.");
        return;
      }
      setActiveTask(task);
      const doc = await vscode.workspace.openTextDocument({
        content: JSON.stringify(task, null, 2),
        language: "json",
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),

    vscode.commands.registerCommand("ai2ai.markComplete", async () => {
      await refreshActiveTaskFromDisk();
      let task = getActiveTask() ?? (await findRunningTask(resolveQueueRoot(), resolveTarget()));
      if (!task) {
        void vscode.window.showWarningMessage("AI2AI: No running task to complete.");
        return;
      }

      const summary = await vscode.window.showInputBox({
        prompt: "Brief summary of what the IDE agent did",
        placeHolder: "Fixed failing test in Foo.kt",
        ignoreFocusOut: true,
      });

      if (!summary) {
        return;
      }

      const root = resolveQueueRoot();
      const artifacts = await collectArtifacts(root, task.id);
      await completeTask(root, task, summary, false, undefined, artifacts);
      setActiveTask(null);
      void vscode.window.showInformationMessage(`AI2AI: Task ${task.id.slice(0, 8)} marked complete.`);
      await processQueue();
    }),

    vscode.commands.registerCommand("ai2ai.listChatCommands", async () => {
      const all = await vscode.commands.getCommands(true);
      const relevant = all
        .filter((c) => /antigravity|composer|aichat|chat/i.test(c))
        .sort();
      const doc = await vscode.workspace.openTextDocument({
        content: [
          "AI2AI: chat-related command IDs available in this IDE.",
          "Put working ones into ai2ai.chatOpenCommands / ai2ai.submitCommands.",
          "",
          ...relevant,
        ].join("\n"),
        language: "plaintext",
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),

    vscode.commands.registerCommand("ai2ai.markFailed", async () => {
      await refreshActiveTaskFromDisk();
      let task = getActiveTask() ?? (await findRunningTask(resolveQueueRoot(), resolveTarget()));
      if (!task) {
        void vscode.window.showWarningMessage("AI2AI: No running task to fail.");
        return;
      }

      const error = await vscode.window.showInputBox({
        prompt: "What went wrong?",
        placeHolder: "Agent could not reproduce the bug",
        ignoreFocusOut: true,
      });

      if (!error) {
        return;
      }

      const root = resolveQueueRoot();
      await completeTask(root, task, "Task failed", true, error);
      setActiveTask(null);
      void vscode.window.showWarningMessage(`AI2AI: Task ${task.id.slice(0, 8)} marked failed.`);
      await processQueue();
    })
  );
}

export function deactivate(): void {
  setActiveTask(null);
}
