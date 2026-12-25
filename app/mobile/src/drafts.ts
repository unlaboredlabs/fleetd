// What you were writing in each chat, as Messages keeps it: the words, the files picked for it and the
// bubble it replies to, kept while you look at another chat and when the app starts again. Pure, so it is
// unit-tested; draftsStore.ts keeps it on disk. A file still uploading, or one the hub didn't take, lives only while
// the app runs: after a restart its upload is gone, so it would never finish. One the hub took is good until the hub
// deletes it, 24 h after its upload if no message used it: after that it asks to be attached again (`expired`).
import type { AttachmentRef } from "./desktop";
import type { DraftMention } from "./mentions";
import { chipRanges, type DraftChip } from "./modelChips";
import type { Key } from "./store";

/** A file on its way into the message: a picture's own uri for its thumbnail, its progress, then the hub's reference. */
export interface DraftFile {
  readonly id: number;
  readonly name: string;
  readonly image: string | undefined;
  readonly progress: number;
  readonly ref?: AttachmentRef;
  /** When the hub took it (ms): it deletes an upload no message used 24 h later. */
  readonly uploadedAt?: number;
  readonly error?: string;
}

/** The bubble a draft answers, and its quote above the field. */
export interface DraftReply {
  readonly id: string;
  readonly part: number;
  /** Whose bubble it answers. */
  readonly who: string;
  readonly quote: string;
}

export interface Draft {
  readonly text: string;
  readonly files: readonly DraftFile[];
  readonly reply: DraftReply | undefined;
  /** Structured `@` mentions chosen in the composer, tracked by their `[start, end)` span in `text`. */
  readonly mentions?: readonly DraftMention[];
  readonly chips?: readonly DraftChip[];
}

export type Drafts = Readonly<Record<Key, Draft>>;

export const emptyDraft: Draft = { text: "", files: [], reply: undefined };

const isEmpty = (d: Draft): boolean => d.text === "" && d.files.length === 0 && d.reply === undefined;

/**
 * The composer's round button: Send once there's something to send, a file still uploading included (the message
 * shows as sending and goes once it is up); Stop while the lead works (`canStop`) and nothing is written or picked,
 * since anything written goes as a message it reads at its next step; else none. Stop takes Send's place only once
 * STOP_AFTER_SEND_MS have passed since the last send (`justSent`), so a second tap on Send never stops the bot.
 */
export const sendSlot = (d: Draft, canStop: boolean, justSent = false): "send" | "stop" | "none" => {
  if (d.text.trim() !== "" || d.files.some((f) => f.error === undefined)) return "send";
  return canStop && !justSent && d.text.trim() === "" && d.files.length === 0 ? "stop" : "none";
};

export const STOP_AFTER_SEND_MS = 1500;

/** A file's upload, settled: its name as sent and the workspace's reference, or why not. */
export type FileDone = { readonly name: string } & ({ readonly ref: AttachmentRef; readonly uploadedAt: number } | { readonly error: string });

/**
 * A message's files, sent while some still uploaded, once each has settled (`done`, in order): their references; or
 * the files to put back in the box with the message, each as it went, and why it didn't go.
 */
export const settled = (
  files: readonly DraftFile[],
  done: readonly FileDone[],
): { readonly ok: true; readonly refs: readonly AttachmentRef[] } | { readonly ok: false; readonly files: readonly DraftFile[]; readonly why: string } => {
  const back = files.map((f, i): DraftFile => {
    const d = done[i];
    if (d === undefined) return { id: f.id, name: f.name, image: f.image, progress: 0, error: `${f.name} didn't upload.` };
    return "ref" in d ? { ...f, name: d.name, ref: d.ref, uploadedAt: d.uploadedAt, progress: 1 } : { id: f.id, name: d.name, image: f.image, progress: 0, error: d.error };
  });
  const failed = back.filter((f) => f.error !== undefined);
  if (failed.length === 0) return { ok: true, refs: back.flatMap((f) => (f.ref === undefined ? [] : [f.ref])) };
  return { ok: false, files: back, why: failed.map((f) => f.error).join("\n") };
};

/** How long a draft's upload stays sendable: the hub's 24 h for an unused upload, less an hour for a slow send. */
export const UPLOAD_KEPT_MS = 23 * 3600 * 1000;
export const EXPIRED = "It was uploaded over a day ago, and the workspace doesn't keep an unsent file that long. Remove it and attach it again.";

const stale = (f: DraftFile, now: number): boolean => f.ref !== undefined && f.error === undefined && (f.uploadedAt === undefined || now - f.uploadedAt >= UPLOAD_KEPT_MS);

/** The draft with each upload the hub has deleted by `now` marked as one to attach again; the same draft if none is. */
export const expired = (d: Draft, now: number): Draft =>
  d.files.some((f) => stale(f, now)) ? { ...d, files: d.files.map((f) => (stale(f, now) ? { id: f.id, name: f.name, image: f.image, progress: 0, error: EXPIRED } : f)) } : d;

/** A chat's draft changed: one left empty is forgotten. */
export const withDraft = (drafts: Drafts, key: Key, change: (d: Draft) => Draft): Drafts => {
  const before = drafts[key] ?? emptyDraft;
  const after = change(before);
  if (after === before) return drafts;
  if (!isEmpty(after)) return { ...drafts, [key]: after };
  if (drafts[key] === undefined) return drafts;
  const rest: Record<Key, Draft> = { ...drafts };
  delete rest[key];
  return rest;
};

/** What goes to disk: each draft with only its files the hub has, and none left empty by that. */
export const kept = (drafts: Drafts): Drafts => {
  const out: Record<Key, Draft> = {};
  for (const [key, d] of Object.entries(drafts)) {
    const files = d.files.filter((f) => f.ref !== undefined && f.error === undefined);
    const draft = files.length === d.files.length ? d : { ...d, files };
    if (!isEmpty(draft)) out[key] = draft;
  }
  return out;
};

const str = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const fileOf = (v: unknown): DraftFile | undefined => {
  if (typeof v !== "object" || v === null) return undefined;
  const f = v as Record<string, unknown>;
  const ref = f.ref as Record<string, unknown> | undefined;
  if (!num(f.id) || !str(f.name) || typeof ref !== "object" || ref === null || !str(ref.attachmentId)) return undefined;
  return { id: f.id, name: f.name, image: str(f.image) ? f.image : undefined, progress: 1, ref: ref as unknown as AttachmentRef, ...(num(f.uploadedAt) ? { uploadedAt: f.uploadedAt } : {}) };
};

const replyOf = (v: unknown): DraftReply | undefined => {
  if (typeof v !== "object" || v === null) return undefined;
  const r = v as Record<string, unknown>;
  return str(r.id) && num(r.part) && str(r.who) && str(r.quote) ? { id: r.id, part: r.part, who: r.who, quote: r.quote } : undefined;
};

const mentionOf = (v: unknown, text: string): DraftMention | undefined => {
  if (typeof v !== "object" || v === null) return undefined;
  const m = v as Record<string, unknown>;
  if (!str(m.label) || !num(m.start) || !num(m.end)) return undefined;
  const start = m.start;
  const end = m.end;
  if (start < 0 || end > text.length || text.slice(start, end) !== `@${m.label}`) return undefined;
  if (m.kind === "bot" && str(m.machineId) && str(m.projectId)) {
    return { kind: "bot", machineId: m.machineId, projectId: m.projectId, label: m.label, start, end };
  }
  if (m.kind === "person" && str(m.personId)) {
    return { kind: "person", personId: m.personId, label: m.label, start, end };
  }
  return undefined;
};

/** The drafts file as read back at `now`: whatever doesn't look like a draft is left out, never thrown. */
export const parseDrafts = (v: unknown, now: number): Drafts => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return {};
  const out: Record<Key, Draft> = {};
  for (const [key, raw] of Object.entries(v as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const d = raw as Record<string, unknown>;
    const text = str(d.text) ? d.text : "";
    const mentions = Array.isArray(d.mentions) ? d.mentions.flatMap((m) => mentionOf(m, text) ?? []) : [];
    const chips = Array.isArray(d.chips) ? chipRanges(text, d.chips.filter((chip) => chip && str(chip.model))) : [];
    const draft = expired(
      {
        text,
        files: Array.isArray(d.files) ? d.files.flatMap((f) => fileOf(f) ?? []) : [],
        reply: replyOf(d.reply),
        ...(mentions.length > 0 ? { mentions } : {}),
        ...(chips.length > 0 ? { chips } : {}),
      },
      now,
    );
    if (!isEmpty(draft)) out[key] = draft;
  }
  return out;
};
