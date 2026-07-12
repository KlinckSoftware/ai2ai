import * as vscode from "vscode";
import type { TaskContext, TaskTarget } from "./types";

const DEFAULT_CHAT_COMMANDS: Record<TaskTarget, string[]> = {
  cursor: ["composer.newAgentChat", "aichat.newchataction", "workbench.action.chat.open"],
  // Verified against the installed Antigravity workbench bundle (2026-07):
  // openChatView / openAgent / toggleChatFocus are registered command IDs.
  antigravity: [
    "antigravity.openChatView",
    "antigravity.openAgent",
    "antigravity.toggleChatFocus",
    "workbench.action.chat.open",
  ],
};

const DEFAULT_SUBMIT_COMMANDS: Record<TaskTarget, string[]> = {
  cursor: ["composer.startGeneration", "workbench.action.chat.submit"],
  antigravity: ["workbench.action.chat.submit"],
};

export interface InjectResult {
  chatOpened: boolean;
  pasted: boolean;
  submitted: boolean;
}

function buildPromptBody(prompt: string, context?: TaskContext): string {
  const parts = [prompt];

  if (context?.files?.length) {
    parts.push("", "Referenced files:");
    for (const file of context.files) {
      parts.push(`- @${file}`);
    }
  }

  if (context?.branch) {
    parts.push("", `Branch: ${context.branch}`);
  }

  if (context?.notes) {
    parts.push("", context.notes);
  }

  return parts.join("\n");
}

async function tryCommands(commands: string[]): Promise<boolean> {
  for (const command of commands) {
    try {
      await vscode.commands.executeCommand(command);
      return true;
    } catch {
      // Command not available in this IDE build — try the next candidate
    }
  }
  return false;
}

export async function injectPrompt(
  prompt: string,
  target: TaskTarget,
  context?: TaskContext,
  autoSubmit = false
): Promise<InjectResult> {
  const config = vscode.workspace.getConfiguration("ai2ai");
  const body = buildPromptBody(prompt, context);
  const result: InjectResult = { chatOpened: false, pasted: false, submitted: false };

  // The prompt always lands on the clipboard so the user can paste manually
  // even when every chat command fails.
  const previousClipboard = await vscode.env.clipboard.readText();
  await vscode.env.clipboard.writeText(body);

  const overrides = config.get<string[]>("chatOpenCommands", []);
  const chatCommands = overrides.length > 0 ? overrides : DEFAULT_CHAT_COMMANDS[target];
  result.chatOpened = await tryCommands(chatCommands);

  if (!result.chatOpened) {
    return result;
  }

  await sleep(config.get<number>("pasteDelayMs", 300));
  try {
    await vscode.commands.executeCommand("editor.action.clipboardPasteAction");
    result.pasted = true;
  } catch {
    // Focus was not on a paste target — user pastes manually
  }

  if (autoSubmit && result.pasted) {
    const submitOverrides = config.get<string[]>("submitCommands", []);
    const submitCommands =
      submitOverrides.length > 0 ? submitOverrides : DEFAULT_SUBMIT_COMMANDS[target];
    result.submitted = await tryCommands(submitCommands);
  }

  // Only restore the user's clipboard when the prompt actually landed in chat;
  // otherwise it must stay available for a manual paste.
  if (result.pasted && previousClipboard) {
    await vscode.env.clipboard.writeText(previousClipboard);
  }

  return result;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
