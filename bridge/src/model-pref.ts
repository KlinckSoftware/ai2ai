// Programmatic model selection for Antigravity IDE.
//
// Antigravity persists the agent model picked in the chat panel in its GLOBAL
// state.vscdb (VSCode-style globalStorage), under the unified-state-sync key
// `antigravityUnifiedStateSync.modelPreferences`. The language server treats the
// LOCAL value as authoritative — it does not overwrite it from the cloud on
// startup — so writing this key (while the IDE is closed) sets the model for the
// picker and for every new conversation.
//
// Value encoding (reverse-engineered + verified against the live blob):
//   base64( proto{
//     field1(LEN): {                                  // one map entry
//       field1(LEN str) = "last_selected_agent_model_sentinel_key"
//       field2(LEN):     { field1(LEN str) = base64( proto{ field2 varint = MODEL_ENUM } ) }
//     }
//   } )
// The typed model payload is base64'd a second time into the generic string
// state slot — hence the double base64.
//
// MODEL_ENUM is the exa.codeium_common_pb.Model enum number. Confirmed pattern:
// MODEL_PLACEHOLDER_Mnn == 1000 + nn.

import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";

const STATE_KEY = "antigravityUnifiedStateSync.modelPreferences";
const SENTINEL = Buffer.from("last_selected_agent_model_sentinel_key", "ascii");

/** Friendly model id -> Model enum number, for the models in the Antigravity picker. */
export const MODEL_ALIASES: Record<string, number> = {
  "gemini-3.6-flash-high": 1071,
  "gemini-3.6-flash-medium": 1072,
  "gemini-3.6-flash-low": 1073,
  "gemini-3.5-flash-high": 1047,
  "gemini-3.5-flash-medium": 1020,
  "gemini-3.5-flash-low": 1187,
  "gemini-3.1-pro-high": 1016,
  "gemini-3.1-pro-low": 1036,
  "claude-sonnet-4.6": 1035,
  "claude-opus-4.6": 1026,
};

export interface ResolvedModel {
  num: number;
  label: string;
}

/**
 * Resolve a caller-supplied model id to a Model enum number. Accepts:
 *  - a friendly alias ("gemini-3.6-flash-high", case/spacing/punctuation-insensitive)
 *  - a placeholder name ("M71" or "MODEL_PLACEHOLDER_M71") -> 1000 + nn
 *  - a raw enum number (1071)
 */
export function resolveModel(input: string): ResolvedModel | null {
  const raw = input.trim();

  // Raw enum number
  if (/^\d+$/.test(raw)) {
    return { num: Number(raw), label: `enum ${raw}` };
  }

  // Mnn / MODEL_PLACEHOLDER_Mnn
  const mMatch = raw.match(/^(?:MODEL_PLACEHOLDER_)?M(\d+)$/i);
  if (mMatch) {
    const nn = Number(mMatch[1]);
    return { num: 1000 + nn, label: `M${nn}` };
  }

  // Friendly alias — normalize to lowercase, collapse spaces/underscores to hyphens
  const norm = raw.toLowerCase().replace(/[\s_]+/g, "-");
  if (norm in MODEL_ALIASES) {
    return { num: MODEL_ALIASES[norm], label: norm };
  }
  return null;
}

function varint(n: number): Buffer {
  const out: number[] = [];
  let v = n;
  // Model enums are small (< 2^31); >>> keeps this in unsigned 32-bit range.
  while (true) {
    const b = v & 0x7f;
    v >>>= 7;
    if (v) {
      out.push(b | 0x80);
    } else {
      out.push(b);
      break;
    }
  }
  return Buffer.from(out);
}

/** Encode the state.vscdb value (base64 string) for a given Model enum number. */
export function encodeModelPref(model: number): string {
  const inner = Buffer.concat([Buffer.from([0x10]), varint(model)]); // { field2 varint = model }
  const innerB64 = Buffer.from(inner.toString("base64"), "ascii"); // base64'd into the string slot
  const valueMsg = Buffer.concat([Buffer.from([0x0a]), varint(innerB64.length), innerB64]);
  const entry = Buffer.concat([
    Buffer.from([0x0a]),
    varint(SENTINEL.length),
    SENTINEL,
    Buffer.from([0x12]),
    varint(valueMsg.length),
    valueMsg,
  ]);
  const outer = Buffer.concat([Buffer.from([0x0a]), varint(entry.length), entry]);
  return outer.toString("base64");
}

function readVarint(buf: Buffer, pos: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let i = pos;
  while (i < buf.length) {
    const b = buf[i];
    i += 1;
    value |= (b & 0x7f) << shift;
    if (!(b & 0x80)) break;
    shift += 7;
  }
  return { value, next: i };
}

/** Decode a state.vscdb model-pref value (base64) back to the Model enum number, or null. */
export function decodeModelPref(b64: string): number | null {
  try {
    const buf = Buffer.from(b64, "base64");
    const idx = buf.indexOf(SENTINEL);
    if (idx < 0) return null;
    let i = idx + SENTINEL.length;
    if (buf[i] !== 0x12) return null; // field 2 (value msg)
    i = readVarint(buf, i + 1).next;
    if (buf[i] !== 0x0a) return null; // field 1 (string)
    const { value: sl, next } = readVarint(buf, i + 1);
    const s = buf.subarray(next, next + sl).toString("ascii");
    const inner = Buffer.from(s, "base64");
    if (inner[0] !== 0x10) return null; // field 2 varint
    return readVarint(inner, 1).value;
  } catch {
    return null;
  }
}

/** Resolve the Antigravity global state.vscdb path (env override wins). */
export function stateDbPath(): string | null {
  const override = process.env.AI2AI_ANTIGRAVITY_STATE_DB;
  if (override) return existsSync(override) ? override : null;
  const appData = process.env.APPDATA;
  if (!appData) return null;
  const p = join(appData, "Antigravity IDE", "User", "globalStorage", "state.vscdb");
  return existsSync(p) ? p : null;
}

/** Read the currently-persisted model enum, or null if unset/unreadable. */
export function readCurrentModel(dbPath: string): number | null {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(STATE_KEY) as
      | { value: string | Buffer }
      | undefined;
    if (!row) return null;
    const val = typeof row.value === "string" ? row.value : row.value.toString("utf8");
    return decodeModelPref(val);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/**
 * Write the model preference into state.vscdb (single attempt). The IDE MUST be
 * closed — it locks the DB and rewrites its state on exit, so a write while it
 * runs is lost or blocked. Throws if the DB is locked/unwritable; the caller
 * retries with a delay after killing the IDE.
 */
export function writeModel(dbPath: string, model: number): void {
  const value = encodeModelPref(model);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    db.prepare("INSERT OR REPLACE INTO ItemTable(key, value) VALUES(?, ?)").run(STATE_KEY, value);
  } finally {
    db.close();
  }
}
