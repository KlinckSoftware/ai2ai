/**
 * Implements the ai2ai completion protocol and the result-file directive.
 * Manages in-workspace staging vs ~/.ai2ai directory locations.
 * Handles relocating staged artifacts to their final destinations.
 * Parses the result file for success or FAILED markers.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  artifactsDir,
  resultFilePath,
  resultsDir,
  stagingArtifactsDir,
  stagingRoot,
} from "./paths";

export async function ensureResultsDir(root: string): Promise<void> {
  await fs.mkdir(resultsDir(root), { recursive: true });
}

export async function ensureArtifactsDir(root: string, id: string): Promise<void> {
  await fs.mkdir(artifactsDir(root, id), { recursive: true });
}

/** Ensure the folders the agent will write into (result file's dir + artifacts). */
export async function ensureReportDirs(resultFile: string, artifactsFolder: string): Promise<void> {
  await fs.mkdir(path.dirname(resultFile), { recursive: true });
  await fs.mkdir(artifactsFolder, { recursive: true });
}

/**
 * Move artifacts the agent wrote into the in-workspace staging folder over to
 * ~/.ai2ai/results/<id>.artifacts so Claude reads them at stable paths. Uses
 * copy+unlink (workspace and home may be on different drives). Returns the new
 * absolute paths.
 */
export async function relocateStagedArtifacts(
  root: string,
  workspaceRoot: string,
  id: string
): Promise<string[]> {
  const srcDir = stagingArtifactsDir(workspaceRoot, id);
  let names: string[];
  try {
    names = (await fs.readdir(srcDir, { withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
  if (names.length === 0) {
    return [];
  }

  const destDir = artifactsDir(root, id);
  await fs.mkdir(destDir, { recursive: true });

  const moved: string[] = [];
  for (const name of names) {
    const to = path.join(destDir, name);
    try {
      await fs.copyFile(path.join(srcDir, name), to);
      await fs.unlink(path.join(srcDir, name));
      moved.push(to);
    } catch {
      // Skip anything we can't move
    }
  }
  return moved;
}

/** Remove the per-task staging folder, and the parent `.ai2ai` if now empty. */
export async function cleanupStaging(workspaceRoot: string, id: string): Promise<void> {
  const dir = stagingRoot(workspaceRoot, id);
  try {
    await fs.rm(dir, { recursive: true, force: true });
  } catch {
    // best effort
  }
  try {
    const parent = path.dirname(dir); // <workspace>/.ai2ai
    if ((await fs.readdir(parent)).length === 0) {
      await fs.rmdir(parent);
    }
  } catch {
    // parent not empty or gone — fine
  }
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
export function resultDirective(resultFile: string, artifactsFolder: string, progressFile: string): string {
  return [
    "",
    "---",
    "AI2AI completion protocol — follow exactly when you are done:",
    `1. If you produce any files (generated images, diagrams, exported assets, etc.), SAVE them into this folder (create it if needed): ${artifactsFolder}`,
    `2. Write a short summary of what you did to this exact file (create it, or overwrite if it exists): ${resultFile}`,
    "   - Plain text or markdown only. If you saved artifacts, list their filenames.",
    "   - If you could NOT complete the task, make the first line `FAILED: <reason>`.",
    "Write the summary file LAST — it signals completion, so do not write it until everything else (including saving artifacts) is done.",
    `3. After each major step, append a short line to this progress file (create it if needed) so the watchdog knows work continues: ${progressFile}`,
  ].join("\n");
}

export async function statResultFile(root: string, id: string): Promise<ResultFileStat | null> {
  return statFile(resultFilePath(root, id));
}

export async function statFile(p: string): Promise<ResultFileStat | null> {
  try {
    const s = await fs.stat(p);
    return s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : null;
  } catch {
    return null;
  }
}

export async function readTextFile(p: string): Promise<string | null> {
  try {
    return (await fs.readFile(p, "utf8")).trim();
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
