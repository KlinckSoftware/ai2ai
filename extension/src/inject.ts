import * as vscode from "vscode";
import { resultDirective } from "./results";
import type { TaskContext, TaskTarget } from "./types";

const DEFAULT_CHAT_COMMANDS: Record<TaskTarget, string[]> = {
  cursor: ["composer.newAgentChat", "aichat.newchataction", "workbench.action.chat.open"],
  // Verified live via "AI2AI: List Chat Commands" on Antigravity 1.107.0.
  antigravity: [
    "antigravity.startNewConversation",
    "antigravity.openAgent",
    "antigravity.agentSidePanel.open",
    "antigravity.agentSidePanel.focus",
    "antigravity.toggleChatFocus",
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

export interface ReportTargets {
  resultFile: string;
  artifactsFolder: string;
  progressFile: string;
}

function buildPromptBody(
  prompt: string,
  context?: TaskContext,
  report?: ReportTargets,
  imageRefs?: string[]
): string {
  const parts = [prompt];

  if (context?.files?.length) {
    parts.push("", "Referenced files:");
    for (const file of context.files) {
      parts.push(`- @${file}`);
    }
  }

  if (imageRefs?.length) {
    parts.push("", "Attached images — open and VIEW each with your file viewing tool before responding:");
    for (const ref of imageRefs) {
      parts.push(`- ${ref}`);
    }
  }

  if (context?.branch) {
    parts.push("", `Branch: ${context.branch}`);
  }

  if (context?.notes) {
    parts.push("", context.notes);
  }

  if (report) {
    parts.push(resultDirective(report.resultFile, report.artifactsFolder, report.progressFile));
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
  autoSubmit = false,
  report?: ReportTargets,
  imageRefs?: string[]
): Promise<InjectResult> {
  const config = vscode.workspace.getConfiguration("ai2ai");
  const body = buildPromptBody(prompt, context, report, imageRefs);
  const result: InjectResult = { chatOpened: false, pasted: false, submitted: false };

  // The prompt always lands on the clipboard so the user can paste manually
  // even when every chat command fails.
  const previousClipboard = await vscode.env.clipboard.readText();
  await vscode.env.clipboard.writeText(body);

  // Antigravity exposes a direct prompt-delivery command — try it before the
  // open-chat-then-paste dance. Clipboard copy above stays as the backup.
  if (target === "antigravity") {
    try {
      // Confirmed on 1.107.0: this delivers AND submits the prompt (the IDE
      // asks the user to allow the command once).
      await vscode.commands.executeCommand("antigravity.sendPromptToAgentPanel", body);
      result.chatOpened = true;
      result.pasted = true;
      result.submitted = true;
      return result;
    } catch {
      // Command missing or signature mismatch — fall back to open + paste
    }
  }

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
