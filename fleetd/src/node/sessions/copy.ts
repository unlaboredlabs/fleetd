// `session_copy`: a lead's Claude session, as the workspace keeps a copy of it so the lead can carry on on another
// computer (shared/session_copy.ts). The node reads claude's own file of the session up to its last whole line, masks
// it as the scrub masks the file once claude exits (./scrub.ts: the session's secrets, the values filled into its
// browsers, private keys) and every well-known credential's shape besides, and answers the piece the workspace's copy
// lacks. Nothing goes that the file doesn't hold, and no key goes as it is.
import { readFileSync } from "node:fs";
import type { SessionCopy } from "../../shared/sessions.ts";
import { copyPiece, maskKeyShapes, wholeLines } from "../../shared/session_copy.ts";
import { maskTranscript } from "./scrub.ts";

/** The roles whose sessions are copied: a bot's lead, and the assistant that is a no-repo bot's lead. */
export const COPIED_ROLES: readonly string[] = ["lead", "assistant"];

/** The transcript's masked text, whole lines only; empty when claude hasn't written the file yet. */
export function maskedTranscript(file: string | undefined, secrets: [string, string][], filled: [string, string][]): Uint8Array {
  let raw: Uint8Array;
  try {
    raw = file ? readFileSync(file) : new Uint8Array();
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
    raw = new Uint8Array();
  }
  const text = new TextDecoder().decode(wholeLines(raw));
  return new TextEncoder().encode(maskKeyShapes(maskTranscript(text, secrets, filled)));
}

/** The piece of session `sessionId`'s masked transcript a workspace holding `held` lacks. */
export function copyOf(
  s: { sessionId: string; projectId: string; cwd: string; file: string | undefined; secrets: [string, string][]; filled: [string, string][] },
  held?: { offset: number; sha256: string },
): SessionCopy {
  const masked = maskedTranscript(s.file, s.secrets, s.filled);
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
