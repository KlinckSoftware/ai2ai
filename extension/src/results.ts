import * as fs from "node:fs/promises";
import * as path from "node:path";
import { artifactsDir, resultFilePath, resultsDir } from "./paths";

export async function ensureResultsDir(root: string): Promise<void> {
  await fs.mkdir(resultsDir(root), { recursive: true });
}

export async function ensureArtifactsDir(root: string, id: string): Promise<void> {
  await fs.mkdir(artifactsDir(root, id), { recursive: true });
}

/** Absolute paths of every file the agent saved into the task's artifacts folder. */
export async function collectArtifacts(root: string, id: string): Promise<string[]> {
  const dir = artifactsDir(root, id);
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile())
      .map((e) => path.join(dir, e.name))
      .sort();
  } catch {
    return [];
  }
}

export interface ResultFileStat {
  size: number;
  mtimeMs: number;
}

export interface ParsedResult {
  failed: boolean;
  summary: string;
  error?: string;
}

/** Directive appended to agent-mode prompts so the agent reports back on disk. */
export function resultDirective(resultFile: string, artifactsFolder: string): string {
  return [
    "",
    "---",
    "AI2AI completion protocol — follow exactly when you are done:",
    `1. If you produce any files (generated images, diagrams, exported assets, etc.), SAVE them into this folder (create it if needed): ${artifactsFolder}`,
    `2. Write a short summary of what you did to this exact file (create it, or overwrite if it exists): ${resultFile}`,
    "   - Plain text or markdown only. If you saved artifacts, list their filenames.",
    "   - If you could NOT complete the task, make the first line `FAILED: <reason>`.",
    "Write the summary file LAST — it signals completion, so do not write it until everything else (including saving artifacts) is done.",
  ].join("\n");
}

export async function statResultFile(root: string, id: string): Promise<ResultFileStat | null> {
  try {
    const s = await fs.stat(resultFilePath(root, id));
    if (!s.isFile()) {
      return null;
    }
    return { size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}

export async function readResultFile(root: string, id: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(resultFilePath(root, id), "utf8");
    return raw.trim();
  } catch {
    return null;
  }
}

export async function deleteResultFile(root: string, id: string): Promise<void> {
  try {
    await fs.unlink(resultFilePath(root, id));
  } catch {
    // Already gone — fine
  }
}

export function parseResult(content: string): ParsedResult {
  const failedMatch = /^\s*FAILED\s*[:\-]?\s*(.*)$/is.exec(content);
  if (failedMatch) {
    const reason = failedMatch[1].trim() || "Agent reported failure without detail";
    return { failed: true, summary: "Task failed", error: reason };
  }
  return { failed: false, summary: content };
}
