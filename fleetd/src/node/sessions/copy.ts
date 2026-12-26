// `session_copy`: a lead's Claude session, as the workspace keeps a copy of it so the lead can carry on on another
// computer (shared/session_copy.ts). The node reads claude's own file of the session up to its last whole line, masks
// it as the scrub masks the file once claude exits (./scrub.ts: the session's secrets, the values filled into its
// browsers, private keys) and every well-known credential's shape besides, and answers the piece the workspace's copy
// lacks. Nothing goes that the file doesn't hold, and no key goes as it is.
//
// `session_restore` stages such a copy here, piece by piece, for the launch of a lead with `restore`: the launch puts
// it where claude reads the new session's conversation, as the new session's own (rehomeTranscript), and claude
// resumes it. A staged copy no launch took is swept after STAGED_KEPT_MS.
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mkdirPrivate } from "../config.ts";
import type { SessionCopy } from "../../shared/sessions.ts";
import { copyPiece, maskKeyShapes, rehomeTranscript, sessionFileAt, wholeLines } from "../../shared/session_copy.ts";
import { Masker } from "../mask.ts";
import { maskTranscript } from "./scrub.ts";

/** The roles whose sessions are copied: a bot's lead, and the assistant that is a no-repo bot's lead. */
export const COPIED_ROLES: readonly string[] = ["lead", "assistant"];

export async function readTranscript(configDir: string, cwd: string, id: string): Promise<Uint8Array> {
  const file = sessionFileAt(configDir, await realpath(cwd).catch(() => cwd), id);
  try {
    return file ? await readFile(file) : new Uint8Array();
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
    return new Uint8Array();
  }
}

/** The transcript's masked text, whole lines only; empty when claude hasn't written the file yet. */
function maskedTranscript(raw: Uint8Array, secrets: [string, string][], filled: [string, string][]): Uint8Array {
  const text = new TextDecoder().decode(wholeLines(raw));
  // Key shapes first, on the text as claude wrote it: a thinking block holding a key or one of the session's values
  // goes whole there (a masked one would fail its signature), before the values are masked everywhere else.
  const finder = Masker.thorough([...secrets, ...filled]);
  return new TextEncoder().encode(maskTranscript(maskKeyShapes(text, (t) => finder.finds(t)), secrets, filled));
}

/** The piece of session `sessionId`'s masked transcript a workspace holding `held` lacks. */
export function copyOf(
  s: { sessionId: string; projectId: string; cwd: string; raw: Uint8Array; secrets: [string, string][]; filled: [string, string][] },
  held?: { offset: number; sha256: string },
): SessionCopy {
  const masked = maskedTranscript(s.raw, s.secrets, s.filled);
  const piece = copyPiece(masked, held);
  return {
    sessionId: s.sessionId,
    projectId: s.projectId,
    cwd: s.cwd,
    offset: piece.offset,
    size: masked.length,
    sha256: piece.sha256,
    dataB64: Buffer.from(masked.subarray(piece.offset, piece.end)).toString("base64"),
    more: piece.more,
  };
}

/** The writes a staged copy and its restore make: test/property/crash-copy.test.ts stops the node at any one of them. */
export const copyWrites = { writeFileSync, appendFileSync, rmSync };

/** How long a staged copy no launch took is kept. */
export const STAGED_KEPT_MS = 24 * 3_600_000;

/** Where the copy staged for session `sessionId` waits for its launch. */
export const stagedPath = (home: string, sessionId: string) => join(home, "restore", `${sessionId}.jsonl`);

/** The staged bytes at [offset, offset + length), or undefined when the file is shorter. */
export function stagedAt(path: string, offset: number, length: number): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return undefined;
  }
  try {
    const out = Buffer.alloc(length);
    const read = readSync(fd, out, 0, length, offset);
    return read === length ? out : undefined;
  } finally {
    closeSync(fd);
  }
}

const sizeOf = (path: string) => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

/**
 * Stages a piece of a session's copy (`session_restore`): a piece the staged copy already holds is nothing to do, one
 * from 0 starts it over, one from its end goes on, as does one it holds the start of (sent again after a node died
 * appending it); any other offset is refused with what it holds. Sweeps the copies no launch took.
 */
export function stagePiece(home: string, sessionId: string, offset: number, data: Uint8Array, now = Date.now()): void {
  const dir = join(home, "restore");
  mkdirPrivate(dir);
  for (const name of readdirSync(dir)) {
    const other = join(dir, name);
    try {
      if (now - statSync(other).mtimeMs > STAGED_KEPT_MS) rmSync(other, { force: true });
    } catch {}
  }
  const path = stagedPath(home, sessionId);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error(`offset ${offset} is no byte offset`);
  const held = stagedAt(path, offset, data.length);
  if (held && held.equals(data)) return;
  if (offset === 0) {
    copyWrites.writeFileSync(path, data, { mode: 0o600 });
    return;
  }
  const size = sizeOf(path);
  // A piece sent again whose append a node that died cut part way: the staged copy ends on its first bytes, and the
  // rest goes on.
  const torn = size > offset && size < offset + data.length ? stagedAt(path, offset, size - offset) : undefined;
  if (torn?.equals(data.subarray(0, torn.length))) {
    copyWrites.appendFileSync(path, data.subarray(torn.length), { mode: 0o600 });
    return;
  }
  if (offset !== size) throw new Error(`the staged copy of ${sessionId} holds ${size} bytes: send its next piece from ${size}, or start it over from 0`);
  copyWrites.appendFileSync(path, data, { mode: 0o600 });
}

/** Puts the copy staged for `sessionId` at `file` (where claude reads that session's conversation), as its own; false
 * when none is staged. The staged copy stays until the launch has stored the session (dropStaged): a node that dies
 * before then still has it for the launch sent again. */
export function placeRestored(home: string, sessionId: string, file: string): boolean {
  const path = stagedPath(home, sessionId);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  mkdirSync(dirname(file), { recursive: true });
  copyWrites.writeFileSync(file, rehomeTranscript(text, sessionId), { mode: 0o600 });
  return true;
}

/** Lets the copy staged for `sessionId` go, once its launch stored the session. */
export function dropStaged(home: string, sessionId: string): void {
  copyWrites.rmSync(stagedPath(home, sessionId), { force: true });
}

/** Whether a copy is staged for `sessionId`. */
export const staged = (home: string, sessionId: string) => sizeOf(stagedPath(home, sessionId)) > 0;
