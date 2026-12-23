// A lead's Claude session as the workspace keeps a copy of it, so the lead can carry on on another computer: claude's
// own `<id>.jsonl` (what `--resume` reads), masked, sent in pieces after each of the lead's turns (the `session_copy`
// session call), and put back on a computer before its claude resumes (`session_restore` and a launch's `restore`).
// Pure: the node, the hub and fleetd cloud's boxes read it alike.
//
// The copy is the masked file's bytes up to its last whole line. Its offsets count bytes of that masked text, and the
// workspace sends back the offset and SHA-256 it holds: while the node's masked text still starts with those bytes it
// answers only what is new, else (a scrub or a resume rewrote an earlier line) the whole text from 0 again.
import { join } from "node:path";

/** The most bytes one `session_copy` answer, or one `session_restore` call, carries. */
export const SESSION_COPY_PIECE = 4 * 1024 * 1024;

const DATABASE = new TextEncoder().encode("SQLite format 3\0");
/** Whether a lead's copy is a database, as OpenCode keeps a conversation, not Claude's lines. */
export const isDatabase = (copy: Uint8Array): boolean => copy.length > DATABASE.length && DATABASE.every((b, i) => copy[i] === b);

/** What a credential's text is replaced with in a copy. */
export const KEY_HIDDEN = "[key hidden]";

/** Where a key shape starts: after a character no word holds; after an escape (`\n`, `\t`, `\u0001`, …) left in text
 * that was JSON itself (a tool's JSON answer, an API's body, a command that prints `\n`), however deep; or after a
 * terminal's colour code (`ESC[1;32m`, its ESC as it is or escaped), as coloured output puts one before a key. */
const KEY_START = String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\[nrtbf])|(?<=\\u[0-9A-Fa-f]{4})|(?<=(?:\x1b|\\u001[bB]|\\x1[bB]|\\033|\\e)\[[0-9;?]*[A-Za-z]))`;

/**
 * Well-known credential shapes, masked in a copy whoever's they are: what the node knows as a secret is masked by its
 * value besides. Each is made of characters a JSON string holds as they are, so a masked line stays JSON.
 */
export const KEY_SHAPES: readonly RegExp[] = [
  String.raw`sk-ant-[A-Za-z0-9_-]{20,}`,
  String.raw`sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{40,}`,
  String.raw`gh[pousr]_[A-Za-z0-9]{30,}`,
  String.raw`github_pat_[A-Za-z0-9_]{40,}`,
  String.raw`glpat-[A-Za-z0-9_-]{20,}`,
  String.raw`(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
  String.raw`AIza[0-9A-Za-z_-]{35}`,
  String.raw`xox[abposr]-[A-Za-z0-9-]{10,}`,
  String.raw`[sr]k_(?:live|test)_[0-9A-Za-z]{20,}`,
  String.raw`npm_[A-Za-z0-9]{36}\b`,
  String.raw`eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`,
].map((shape) => new RegExp(KEY_START + shape, "g"));

/** A decoded string with every well-known credential shape (KEY_SHAPES) masked. */
export function maskKeyText(text: string): string {
  let out = text;
  for (const shape of KEY_SHAPES) out = out.replace(shape, KEY_HIDDEN);
  return out;
}

/** A line worth parsing: it holds the start of some KEY_SHAPES shape, wherever it sits (after an escape too). */
const MAYBE_KEY = /sk-|gh[pousr]_|github_pat_|glpat-|AKIA|ASIA|AIza|xox[abposr]-|[sr]k_(?:live|test)_|npm_|eyJ/;

/** Whether `record`'s field `key` is opaque data that only looks like text, which a mask would break: an image's or a
 * file's base64, and a thinking block's signature or a redacted one's data, which the API checks when the session
 * resumes. */
const opaque = (record: Record<string, unknown>, key: string) =>
  key === "base64" ||
  (key === "data" && (record.type === "base64" || record.type === "redacted_thinking")) ||
  (key === "signature" && record.type === "thinking");

/** A thinking block: its text is what the API's signature covers. */
const isThinking = (v: unknown): v is { type: "thinking"; thinking: string } =>
  v !== null && typeof v === "object" && (v as { type?: unknown }).type === "thinking" && typeof (v as { thinking?: unknown }).thinking === "string";

/** `value` (a parsed record) with each string's key shapes masked, but its opaque data (`opaque`). A thinking block
 * whose text holds a key, or what `secret` finds, goes whole: masked, its signature would no longer match, and the API
 * would refuse the resumed session's call; without it, the API takes the earlier turn as it is. */
function maskKeyValue(value: unknown, secret?: (text: string) => boolean, dropped = { thinking: 0 }): unknown {
  if (typeof value === "string") return maskKeyText(value);
  if (Array.isArray(value))
    return value
      .filter((v) => {
        const drop = isThinking(v) && (maskKeyText(v.thinking) !== v.thinking || !!secret?.(v.thinking));
        if (drop) dropped.thinking++;
        return !drop;
      })
      .map((v) => maskKeyValue(v, secret, dropped));
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) out[k] = typeof v === "string" && opaque(record, k) ? v : maskKeyValue(v, secret, dropped);
  return out;
}

/** A message of the person's (or the workspace's): a user record that isn't a tool's result or claude's own note, or
 * the attachment claude files a message sent while it worked as (a queued command, with no user record of it). One
 * after a finished answer opens a turn; one sent while the lead worked sits inside the turn. */
export const fromPerson = (line: string) =>
  (line.includes('"type":"user"') && !line.includes('"tool_result"') && !line.includes('"isMeta":true')) ||
  (line.includes('"type":"attachment"') && line.includes('"type":"queued_command"'));

/** Whether masking `before` into `after` took every block of a record's message: a record of only a thinking block
 * that held a key. */
function emptied(before: unknown, after: unknown): boolean {
  const content = (r: unknown) => (r as { message?: { content?: unknown } } | null)?.message?.content;
  const was = content(before);
  const now = content(after);
  return Array.isArray(was) && was.length > 0 && Array.isArray(now) && now.length === 0;
}

/** `out` (masked lines) up to the turn that opens at `turn`, with only the person's messages of that turn after it,
 * each linked to the one before. */
function cutTurn(out: string[], turn: number): string {
  const kept = out.slice(0, turn + 1);
  const uuidOf = (line: string) => {
    try {
      return (JSON.parse(line) as { uuid?: unknown }).uuid;
    } catch {
      return undefined;
    }
  };
  let parent = uuidOf(out[turn]!);
  for (const line of out.slice(turn + 1)) {
    if (!fromPerson(line)) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    kept.push(record.parentUuid === (parent ?? null) ? line : JSON.stringify({ ...record, parentUuid: parent ?? null }));
    parent = record.uuid;
  }
  return kept.concat([""]).join("\n");
}

/**
 * `text` (a transcript's lines) with every well-known credential shape (KEY_SHAPES) masked. A JSON line's shapes are
 * found in its decoded strings, so a key just after an escape (`\n`, the `\t` of a numbered line) is masked as one
 * after a space; a line that isn't JSON is masked as text. A thinking block holding a key, or what `secret` finds (the
 * values the caller masks after this), is dropped whole, signature and all; a record left with no block goes too, its
 * children linked to its parent, so claude reads the conversation through as before. Every other line stays byte for
 * byte. When an unfinished last turn lost a thinking block, its answer so far goes (below): a copy that then holds
 * less than the workspace's is sent again from 0 (copyPiece).
 */
export function maskKeyShapes(text: string, secret?: (text: string) => boolean): string {
  const maybe = (t: string) => MAYBE_KEY.test(t) || (secret?.(t) ?? false);
  if (!maybe(text)) return text;
  // A dropped record's uuid → its parent's, so the records under it hang where it hung.
  const parents = new Map<string, unknown>();
  const out: string[] = [];
  // The last turn: where it starts in `out`, whether a thinking block of it went, and how its last answer ends.
  let turn = -1;
  const dropped = { thinking: 0 };
  let ends: "text" | "other" = "text";
  for (const line of text.split("\n")) {
    if (fromPerson(line) && ends === "text") {
      turn = out.length;
      dropped.thinking = 0;
      ends = "text";
    } else if (line.includes('"type":"assistant"')) {
      ends = line.includes('"type":"text"') && !line.includes('"type":"tool_use"') ? "text" : "other";
    }
    const relink = parents.size > 0 && [...parents.keys()].some((id) => line.includes(id));
    if (!relink && !maybe(line)) {
      out.push(line);
      continue;
    }
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      out.push(maskKeyText(line));
      continue;
    }
    let next = maskKeyValue(entry, secret, dropped);
    if (next !== null && typeof next === "object" && !Array.isArray(next)) {
      const record = next as Record<string, unknown>;
      const parent = typeof record.parentUuid === "string" && parents.has(record.parentUuid) ? parents.get(record.parentUuid) : record.parentUuid;
      if (emptied(entry, next)) {
        if (typeof record.uuid === "string") parents.set(record.uuid, parent ?? null);
        continue;
      }
      if (parent !== record.parentUuid) next = { ...record, parentUuid: parent };
    }
    const masked = JSON.stringify(next);
    out.push(masked === JSON.stringify(entry) ? line : masked);
  }
  // A turn the machine left unfinished (its last answer a tool call, or no answer yet) whose thinking went: the API
  // may refuse a resume whose last turn lacks its thinking, so claude's answer so far and its tools' results go. The
  // person's messages stay, the one that opened the turn and each sent while the lead worked, each under the one
  // before; the moved lead's first turn answers them (hub/leads/movedLine).
  if (dropped.thinking > 0 && ends !== "text") return turn < 0 ? "" : cutTurn(out, turn);
  return out.join("\n");
}

/** Where claude files session `id` started in `cwd` (what `--resume` reads), for a `cwd` already resolved: claude names
 * the folder for the real path, each character other than a letter or a digit a dash. Undefined past claude's limit. */
export function sessionFileAt(configDir: string, cwd: string, id: string): string | undefined {
  // A character outside the BMP becomes two dashes, as JavaScript's replace works on UTF-16 units.
  const name = cwd.replace(/[^A-Za-z0-9]/g, "-");
  return name.length <= 200 ? join(configDir, "projects", name, `${id}.jsonl`) : undefined;
}

/** The text of `bytes` up to and with its last newline: a line claude is still writing waits for the next copy. */
export function wholeLines(bytes: Uint8Array): Uint8Array {
  const end = bytes.lastIndexOf(0x0a) + 1;
  return bytes.subarray(0, end);
}

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** One piece of a copy: from `offset`, `end` its end, `sha256` the hash of the masked text up to `end`, `more` when
 * text is left past it. */
export type CopyPiece = { offset: number; end: number; sha256: string; more: boolean };

/**
 * The piece of `masked` (whole lines) to send to a workspace that holds `held`: from its end while `masked` still
 * starts with what it holds, else from 0. At most SESSION_COPY_PIECE bytes, cut at a line's end unless one line is
 * longer.
 */
export function copyPiece(masked: Uint8Array, held?: { offset: number; sha256: string }): CopyPiece {
  let offset = 0;
  if (held && held.offset > 0 && held.offset <= masked.length && sha256(masked.subarray(0, held.offset)) === held.sha256) offset = held.offset;
  let end = masked.length;
  if (end - offset > SESSION_COPY_PIECE) {
    const window = masked.subarray(offset, offset + SESSION_COPY_PIECE);
    const cut = window.lastIndexOf(0x0a) + 1;
    end = offset + (cut > 0 ? cut : SESSION_COPY_PIECE);
  }
  return { offset, end, sha256: sha256(masked.subarray(0, end)), more: end < masked.length };
}

/**
 * A copy of a session's transcript as session `sessionId`'s own: each record's `sessionId` becomes it, so a lead
 * started again under a new id (on another computer, or back on its machine) resumes the conversation as its own. A
 * line that isn't a JSON object stays as it is; so does every other field.
 */
export function rehomeTranscript(text: string, sessionId: string): string {
  return text
    .split("\n")
    .map((line) => {
      if (!line.includes('"sessionId"')) return line;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        return line;
      }
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return line;
      const record = entry as Record<string, unknown>;
      if (typeof record.sessionId !== "string" || record.sessionId === sessionId) return line;
      return JSON.stringify({ ...record, sessionId });
    })
    .join("\n");
}
