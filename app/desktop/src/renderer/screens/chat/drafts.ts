// Each project's unsent words and attachments, for the window's life rather than the chat view's: leave a project
// mid-sentence (or mid-upload) and it is all still in the box when you come back. Uploads go through the data
// layer's call and land here even if the view has gone. The words and the uploaded files also outlive the app
// (persistDrafts): a file by its reference, as the hub has it. The hub deletes one no message carried after a day, so
// an older one is dropped, as is one that never got there, and the box says so.

import { useCallback, useRef } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { ATTACHMENT_MAX_BYTES, CHAT_TEXT_MAX, type AttachmentMime, type AttachmentRef, type ChatChip, type ChatMention } from "../../../shared/contracts";
import { editChips, inlineChips, shiftChips, type DraftChip, type ReplacedSelection } from "./modelChips";
import type { DraftMention } from "../../../shared/mentions";
import type { DataLayer } from "../../src/data/queries";
import { useDataLayer } from "../../src/data/react";
import { holdOnReload } from "../../src/held";
import { sendFile, UP_LAST_PIECE_BYTES, type Wait } from "../../../shared/transfer";
import { TAKES } from "../../../shared/files";
import { fmtBytes, looksText, MAX_ATTACHMENTS, mimeFor, TEXT_HEAD, thumbnail, toBase64 } from "./attachments";

/** Uploaded: the hub's reference to the file, which a message carries. */
export type Upload = { readonly ok: true; readonly ref: AttachmentRef } | { readonly ok: false; readonly message: string };

export interface Attached {
  readonly local: number;
  readonly name: string;
  readonly bytes: number;
  /** Undefined while it uploads. */
  readonly upload?: Upload;
  /** When the hub had it, in ms: it keeps a file no message carried for a day. */
  readonly at?: number;
  /** The file itself, kept while its upload failed, for Try again. */
  readonly file?: File;
  /** The member who attached it: the workspace takes it from their key alone. */
  readonly by?: string | undefined;
  /** A picture's small square, as a data: URL, once drawn, and the picture itself for its large preview, until the app quits. */
  readonly thumb?: { readonly src: string; readonly picture?: File };
}

export interface Draft {
  readonly answerClosed?: true;
  readonly text: string;
  readonly chips?: readonly DraftChip[] | undefined;
  readonly attached: readonly Attached[];
  /** Chosen `@` mentions in `text` (by `[start, end)` span), kept across navigation. */
  readonly mentions?: readonly DraftMention[] | undefined;
  /** Structured mentions restored from Edit on a queued/refused send, hydrated into spans by `MentionPicker`. */
  readonly pendingMentions?: readonly ChatMention[] | undefined;
  /** Why the last attach or send didn't go, in a sentence. */
  readonly error?: string;
}

export const emptyDraft: Draft = { text: "", attached: [] };

type State = Readonly<Record<string, Draft>>;

export interface Drafts {
  readonly store: StoreApi<State>;
  /** Current draft for `key`, synchronously up to date even during fast uncontrolled typing. */
  get(key: string): Draft;
  set(key: string, next: (now: Draft) => Draft): void;
  /**
   * Updates `key`'s typed text (and clears any stale error) without bumping the external-change revision: the
   * composer's uncontrolled textarea already shows the text, so normal prose keystrokes avoid re-rendering React.
   */
  type(key: string, text: string, mentions?: readonly DraftMention[], caret?: number, replaced?: ReplacedSelection): void;
  /** Revision incremented only when `key`'s draft changes externally (send, recall, restore, mention, cross-tab sync). */
  externalRev(key: string): number;
  /** Subscribes to plain-prose text changes that bypassed the Zustand store; returns unsubscribe. */
  onTextChange(fn: () => void): () => void;
  /** Non-empty draft texts across all projects (including fast-path typed text), for persistence. */
  allTexts(): Record<string, string>;
  /** Uploads each file (attachment_put); a refused one says why. */
  attach(key: string, files: readonly File[]): void;
  /** A file whose upload failed, uploaded again in its place. */
  retry(key: string, local: number): void;
  /** A message that didn't go, back in the box: its words after any already there, and its files, already uploaded. */
  restore(key: string, text: string, files: readonly AttachmentRef[], mentions?: readonly ChatMention[], chips?: readonly ChatChip[]): void;
  /**
   * A message sent while some of `attached` still uploaded, its files once each has: all uploaded, their references in
   * order; else undefined, and the message is back in the box (`text` and its files, a failed one with Try again)
   * saying which didn't upload; or "left" when its writer isn't the one signed in any more, and nothing is in the box.
   */
  whenUploaded(key: string, text: string, attached: readonly Attached[], mentions?: readonly DraftMention[], chips?: readonly DraftChip[]): Promise<readonly AttachmentRef[] | "left" | undefined>;
  /** `attached` with `files` as its uploaded ones: those it has stay as they are, and one still going up or failed stays. */
  merged(attached: readonly Attached[], files: readonly SavedFile[]): readonly Attached[];
  /** Whether a file is still uploading, in a box or for a message sent. */
  busy(): boolean;
}

/** A message's files, taken from the box while some still upload: each with its upload, or why it failed. */
export function uploadsDone(attached: readonly Attached[], ups: readonly (Upload | undefined)[]): { readonly ok: true; readonly refs: readonly AttachmentRef[] } | { readonly ok: false; readonly error: string } {
  const refs: AttachmentRef[] = [];
  for (const [i, a] of attached.entries()) {
    const up = ups[i];
    if (up === undefined) return { ok: false, error: `${a.name} can't be sent: chats take ${TAKES}.` };
    if (!up.ok) return { ok: false, error: `${a.name} didn’t upload: ${up.message} Remove it to send.` };
    refs.push(up.ref);
  }
  return { ok: true, refs };
}

const isEmpty = (d: Draft) =>
  d.text === "" && d.attached.length === 0 && (d.mentions?.length ?? 0) === 0 && (d.pendingMentions?.length ?? 0) === 0 && d.error === undefined;

/** Merges restored mentions after any text already in the box (shifting offsets when appended after `\n\n`). */
const mergedMentions = (existing: Draft, restored: readonly DraftMention[] | undefined): readonly DraftMention[] | undefined => {
  const prev = existing.mentions ?? [];
  if (restored === undefined || restored.length === 0) return prev.length > 0 ? prev : undefined;
  const offset = existing.text.trim() === "" ? 0 : existing.text.length + 2;
  const shifted = restored.map((m) => ({ ...m, start: m.start + offset, end: m.end + offset }));
  const next = offset === 0 ? shifted : [...prev, ...shifted];
  return next.length > 0 ? next : undefined;
};

/**
 * A file too large for one quick call goes as attachment_part pieces, in order, until the link is known to move the rest
 * in one; a piece a dropped link cut off goes again once it is back (shared/transfer.ts). `by`: the member who picked it.
 */
export async function upload(layer: Pick<DataLayer, "call">, file: File, mime: AttachmentMime, by: string | undefined, wait?: Wait): Promise<Upload> {
  const sent = await sendFile(
    (tool, input, timeoutMs) => layer.call(tool, (by === undefined ? input : { ...input, by }) as never, { timeoutMs }),
    file.size,
    (start, end) => file.slice(start, Math.min(end, file.size)).arrayBuffer().then(toBase64),
    file.name,
    mime,
    undefined,
    wait,
    undefined,
    UP_LAST_PIECE_BYTES.desktop,
  );
  return sent.ok ? { ok: true, ref: { attachmentId: sent.attachmentId, name: file.name, mime, bytes: sent.bytes } } : sent;
}

const isSendableText = (text: string): boolean => {
  const n = text.trim().length;
  return n > 0 && n <= CHAT_TEXT_MAX;
};

/** An uploaded file of an unsent message: the hub's reference, when it had it, and a picture's small square. */
interface SavedFile {
  readonly ref: AttachmentRef;
  readonly at: number;
  readonly src?: string | undefined;
}
/** `missing` names the files still on their way up, or refused: they can't be kept, so the box says so. */
type Saved = string | { text: string; chips: DraftChip[]; files?: readonly SavedFile[]; missing?: readonly string[] };
const unpack = (saved: Saved) => typeof saved === "string" ? { text: saved, chips: undefined, files: [], missing: [] } : { text: saved.text, chips: saved.chips.length > 0 ? saved.chips : undefined, files: saved.files ?? [], missing: saved.missing ?? [] };

/** How long an uploaded file is kept in the box: an hour less than the hub keeps one no message carried. */
const FILE_KEPT_MS = 23 * 3600 * 1000;

const savedFiles = (attached: readonly Attached[]): SavedFile[] =>
  attached.flatMap((a) => (a.upload?.ok === true && a.at !== undefined ? [{ ref: a.upload.ref, at: a.at, ...(a.thumb === undefined ? {} : { src: a.thumb.src }) }] : []));

const isUploaded = (a: Attached): boolean => a.upload?.ok === true;

const appended = (draft: Draft, text: string, chips: readonly DraftChip[] = []) => {
  // Files sent alone bring no words back: what is in the box stays as it is.
  if (text === "") return { text: draft.text, chips: draft.chips };
  const prefix = draft.text.trim() === "" ? "" : `${draft.text}\n\n`;
  return { text: prefix + text, chips: [...(draft.chips ?? []), ...shiftChips(chips, prefix.length)] };
};

const attachedOf = ({ ref, at, src }: SavedFile, local: number): Attached => ({ local, name: ref.name, bytes: ref.bytes, upload: { ok: true, ref }, at, ...(src === undefined ? {} : { thumb: { src } }) });

export function createDrafts(layer: Pick<DataLayer, "call"> & Partial<Pick<DataLayer, "store">>, saved: Readonly<Record<string, Saved>> = {}): Drafts {
  const me = () => layer.store?.getState().me;
  /** The member who wrote it is no longer the one signed in, or their sign-in ended. */
  const gone = (by: string | undefined) => by !== undefined && (me() !== by || layer.store?.getState().hub.phase === "refused");
  let nextLocal = 0;
  const store = createStore<State>(() =>
    Object.fromEntries(
      Object.entries(saved).map(([key, value]) => {
        const { files, missing, ...words } = unpack(value);
        const kept = files.filter((f) => Date.now() - f.at < FILE_KEPT_MS);
        const gone = [...files.filter((f) => !kept.includes(f)).map((f) => f.ref.name), ...missing];
        const error = gone.length === 0 ? {} : { error: `${gone.join(", ")} ${gone.length === 1 ? "wasn’t kept. Attach it" : "weren’t kept. Attach them"} again.` };
        return [key, { ...words, attached: kept.map((f) => attachedOf(f, nextLocal++)), ...error }];
      }),
    ),
  );
  const extRevs = new Map<string, number>();
  const liveTexts = new Map<string, string>();
  const textListeners = new Set<() => void>();
  // Each file's upload under way, by its local id, with the file, for a message sent before it finished.
  const uploading = new Map<number, { readonly done: Promise<Upload | undefined>; readonly file: File }>();
  const track = (local: number, file: File, done: Promise<Upload | undefined>) => {
    const entry = { done, file };
    uploading.set(local, entry);
    const over = () => {
      if (uploading.get(local) === entry) uploading.delete(local);
    };
    done.then(over, over);
  };
  const write = (key: string, next: (now: Draft) => Draft, external: boolean) =>
    store.setState((s) => {
      const base = s[key];
      const live = liveTexts.get(key);
      if (live !== undefined) liveTexts.delete(key);
      const prev = live === undefined ? base : { ...(base ?? emptyDraft), text: live };
      let d = next(prev ?? emptyDraft);
      if (prev?.chips?.length && prev.chips === d.chips && prev.text !== d.text) d = { ...d, chips: editChips(prev.text, d.text, prev.chips) };
      if (d === base && live === undefined) return s;
      if (external && d.text !== (prev?.text ?? "")) {
        extRevs.set(key, (extRevs.get(key) ?? 0) + 1);
      }
      if (isEmpty(d)) {
        if (!(key in s)) return s;
        const { [key]: _dropped, ...rest } = s;
        return rest;
      }
      return { ...s, [key]: d };
    }, true);
  const set = (key: string, next: (now: Draft) => Draft) => write(key, next, true);
  const type = (key: string, text: string, mentions?: readonly DraftMention[], caret?: number, replaced?: ReplacedSelection) => {
    // Ultra-fast path for plain-prose typing: when no UI-visible composer flag (sendable, @, $, mentions, error)
    // changed, keep text in liveTexts without touching Zustand or notifying React subscribers at all.
    if (mentions === undefined) {
      const stored = store.getState()[key];
      if (
        stored !== undefined &&
        stored.error === undefined &&
        !stored.chips?.length &&
        (stored.mentions?.length ?? 0) === 0 &&
        (stored.pendingMentions?.length ?? 0) === 0 &&
        isSendableText(text) === isSendableText(stored.text) &&
        text.includes("@") === stored.text.includes("@") &&
        text.includes("$") === stored.text.includes("$")
      ) {
        const cur = liveTexts.get(key) ?? stored.text;
        if (cur === text) return;
        liveTexts.set(key, text);
        for (const fn of textListeners) fn();
        return;
      }
    }
    write(
      key,
      (d) => {
        const nextMentions = mentions === undefined ? d.mentions : mentions.length > 0 ? mentions : undefined;
        if (!replaced && d.text === text && d.error === undefined && d.mentions === nextMentions) return d;
        const { error: _e, ...rest } = d;
        return { ...rest, text, chips: d.chips?.length ? editChips(d.text, text, d.chips, caret, replaced) : undefined, mentions: nextMentions };
      },
      false,
    );
  };
  const get = (key: string): Draft => {
    const base = store.getState()[key];
    const live = liveTexts.get(key);
    if (live !== undefined) return { ...(base ?? emptyDraft), text: live };
    return base ?? emptyDraft;
  };
  const externalRev = (key: string): number => extRevs.get(key) ?? 0;
  const onTextChange = (fn: () => void): (() => void) => {
    textListeners.add(fn);
    return () => {
      textListeners.delete(fn);
    };
  };
  const allTexts = (): Record<string, string> => {
    const out: Record<string, string> = {};
    const state = store.getState();
    for (const [k, d] of Object.entries(state)) {
      const t = liveTexts.get(k) ?? d.text;
      if (t.trim() !== "") out[k] = t;
    }
    for (const [k, t] of liveTexts) {
      if (!(k in out) && t.trim() !== "") out[k] = t;
    }
    return out;
  };
  const settle = (key: string, local: number, upload: Upload | undefined, error?: string, file?: File) =>
    set(key, (d) => ({
      ...d,
      attached: upload ? d.attached.map((a) => (a.local === local ? { ...a, upload, ...(upload.ok ? { at: Date.now() } : file === undefined ? {} : { file }) } : a)) : d.attached.filter((a) => a.local !== local),
      ...(error === undefined ? {} : { error }),
    }));
  // A failed upload says why at once, not only when Send is pressed, and keeps its file for Try again.
  const send = async (key: string, local: number, file: File, mime: AttachmentMime, by: string | undefined): Promise<Upload> => {
    const up = await upload(layer, file, mime, by);
    settle(key, local, up, up.ok || gone(by) ? undefined : `${file.name} didn’t upload: ${up.message}`, file);
    return up;
  };
  return {
    store,
    get,
    set,
    type,
    externalRev,
    onTextChange,
    allTexts,
    restore: (key, text, files, mentions, chips) =>
      set(key, (d) => {
        const room = Math.max(0, MAX_ATTACHMENTS - d.attached.length);
        const left = files.length - room;
        const pending = mentions !== undefined && mentions.length > 0 ? [...(d.pendingMentions ?? []), ...mentions] : d.pendingMentions;
        return {
          ...d,
          ...appended(d, text, inlineChips(text, chips)),
          attached: [...d.attached, ...files.slice(0, room).map((ref): Attached => ({ local: nextLocal++, name: ref.name, bytes: ref.bytes, upload: { ok: true, ref }, at: Date.now() }))],
          ...(pending !== undefined && pending.length > 0 ? { pendingMentions: pending } : {}),
          ...(left > 0 ? { error: `A message carries at most ${MAX_ATTACHMENTS} files; ${left} of its files didn’t fit.` } : {}),
        };
      }),
    attach: (key, files) => {
      let count = (store.getState()[key] ?? emptyDraft).attached.length;
      for (const file of files) {
        if (count >= MAX_ATTACHMENTS) {
          set(key, (d) => ({ ...d, error: `A message carries at most ${MAX_ATTACHMENTS} files.` }));
          return;
        }
        if (file.size > ATTACHMENT_MAX_BYTES) {
          set(key, (d) => ({ ...d, error: `${file.name} is ${fmtBytes(file.size)}; a file is at most ${ATTACHMENT_MAX_BYTES / 1_048_576} MB.` }));
          continue;
        }
        count++;
        const local = nextLocal++;
        const by = me();
        set(key, (d) => {
          const { error: _, ...rest } = d;
          return { ...rest, attached: [...d.attached, { local, name: file.name, bytes: file.size, by }] };
        });
        // A picture shows as itself in the box before it goes, drawn here from the file, never read back.
        if (file.type.startsWith("image/")) {
          void thumbnail(file).then((src) => {
            if (src !== undefined) set(key, (d) => ({ ...d, attached: d.attached.map((a) => (a.local === local ? { ...a, thumb: { src, picture: file } } : a)) }));
          });
        }
        track(
          local,
          file,
          file.slice(0, TEXT_HEAD).arrayBuffer().then(async (head) => {
            const mime = mimeFor(file.name, looksText(head));
            if (mime) return send(key, local, file, mime, by);
            settle(key, local, undefined, `${file.name} can't be sent: chats take ${TAKES}.`);
            return undefined;
          }),
        );
      }
    },
    retry: (key, local) => {
      const a = (store.getState()[key] ?? emptyDraft).attached.find((x) => x.local === local);
      const file = a?.file;
      if (file === undefined) return;
      set(key, (d) => {
        const { error: _, ...rest } = d;
        // Uploading again, as it first did; a picture keeps its square.
        return { ...rest, attached: d.attached.map((x) => (x.local === local ? { local, name: x.name, bytes: x.bytes, by: x.by, ...(x.thumb === undefined ? {} : { thumb: x.thumb }) } : x)) };
      });
      track(
        local,
        file,
        file.slice(0, TEXT_HEAD).arrayBuffer().then(async (head) => {
          const mime = mimeFor(file.name, looksText(head));
          return mime ? send(key, local, file, mime, a?.by) : undefined;
        }),
      );
    },
    merged: (attached, files) => [
      ...files.map((f) => attached.find((a) => a.upload?.ok === true && a.upload.ref.attachmentId === f.ref.attachmentId) ?? attachedOf(f, nextLocal++)),
      ...attached.filter((a) => !isUploaded(a)),
    ],
    busy: () => uploading.size > 0,
    whenUploaded: async (key, text, attached, mentions, chips) => {
      const by = me();
      const files = new Map(attached.map((a) => [a.local, uploading.get(a.local)?.file ?? a.file] as const));
      // An upload that threw rather than answered failed like one the workspace refused, its file kept to try again.
      const ups = await Promise.all(attached.map(async (a) => a.upload ?? uploading.get(a.local)?.done.catch((): Upload => ({ ok: false, message: "It stopped before the workspace had it." }))));
      const done = uploadsDone(attached, ups);
      if (done.ok) return done.refs;
      if (gone(by)) return "left";
      // Back in the box as it was sent, each file with how its upload went; one the hub refused keeps its file for Try again.
      set(key, (d) => {
        const nextMentions = mergedMentions(d, mentions);
        return {
          ...d,
          ...appended(d, text, chips),
          ...(nextMentions === undefined ? {} : { mentions: nextMentions }),
          attached: [
            ...d.attached,
            ...attached.flatMap((a, i): Attached[] => {
              const up = ups[i];
              if (up === undefined) return [];
              const file = files.get(a.local);
              return [{ ...a, upload: up, ...(up.ok ? { at: a.at ?? Date.now() } : file !== undefined ? { file } : {}) }];
            }),
          ].slice(0, MAX_ATTACHMENTS),
          error: done.error,
        };
      });
      return undefined;
    },
  };
}

const STORAGE_KEY = "fleetd.drafts.v1";
/** Writes wait for typing to pause; quitting writes at once. */
const SAVE_AFTER_MS = 300;

const isSavedFile = (f: unknown): f is SavedFile => {
  if (typeof f !== "object" || f === null || !("ref" in f) || !("at" in f) || typeof f.at !== "number") return false;
  const { ref } = f;
  return typeof ref === "object" && ref !== null && "attachmentId" in ref && typeof ref.attachmentId === "string" && "name" in ref && typeof ref.name === "string" && "bytes" in ref && typeof ref.bytes === "number";
};

export const readSaved = (storage: Pick<Storage, "getItem">): Record<string, Saved> => {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? "{}");
    if (typeof parsed !== "object" || parsed === null) return {};
    const saved: Record<string, Saved> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && value !== "") saved[key] = value;
      else if (value && typeof value === "object" && "text" in value && typeof value.text === "string" && "chips" in value && Array.isArray(value.chips)) {
        const chips = inlineChips(value.text, value.chips.filter((chip: unknown): chip is ChatChip => chip !== null && typeof chip === "object" && "model" in chip && typeof chip.model === "string"));
        const files = "files" in value && Array.isArray(value.files) ? value.files.filter(isSavedFile) : [];
        const missing = "missing" in value && Array.isArray(value.missing) ? value.missing.filter((n) => typeof n === "string") : [];
        saved[key] = { text: value.text, chips, ...(files.length > 0 ? { files } : {}), ...(missing.length > 0 ? { missing } : {}) };
      }
    }
    return saved;
  } catch {
    return {};
  }
};

/**
 * Keeps each project's words and uploaded files in `storage` as they change. Returns the flush, which writes a pending
 * change now. A write changes only the projects that changed in this box since its last one: each hub in a window has
 * a box of its own on the one key, and none writes over what another keeps there.
 */
export function persistDrafts(drafts: Drafts, storage: Pick<Storage, "getItem" | "setItem" | "removeItem">): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastChangeAt = 0;
  const packed = (): Record<string, Saved> => {
    const texts: Record<string, Saved> = drafts.allTexts();
    for (const [key, draft] of Object.entries(drafts.store.getState())) {
      const files = savedFiles(draft.attached);
      const missing = draft.attached.filter((a) => !isUploaded(a)).map((a) => a.name);
      if (draft.chips?.length || draft.attached.length > 0)
        texts[key] = { text: drafts.get(key).text, chips: [...(draft.chips ?? [])], ...(files.length > 0 ? { files } : {}), ...(missing.length > 0 ? { missing } : {}) };
    }
    return texts;
  };
  let last = packed();
  const write = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    const now = packed();
    const changed = [...new Set([...Object.keys(last), ...Object.keys(now)])].filter((key) => JSON.stringify(last[key]) !== JSON.stringify(now[key]));
    if (changed.length === 0) return;
    last = now;
    try {
      const next = new Map(Object.entries(readSaved(storage)));
      for (const key of changed) {
        const mine = now[key];
        if (mine === undefined) next.delete(key);
        else next.set(key, mine);
      }
      if (next.size === 0) storage.removeItem(STORAGE_KEY);
      else storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(next)));
    } catch {
      // Storage full or unavailable: the words still live for the window's life.
    }
  };
  const onDue = () => {
    timer = undefined;
    const remaining = SAVE_AFTER_MS - (Date.now() - lastChangeAt);
    if (remaining > 0) {
      timer = setTimeout(onDue, remaining);
      return;
    }
    write();
  };
  // Avoid clearTimeout/setTimeout churn on every keystroke: arm one timer and extend it once if typing continued.
  const schedule = () => {
    lastChangeAt = Date.now();
    if (timer === undefined) timer = setTimeout(onDue, SAVE_AFTER_MS);
  };
  drafts.onTextChange(schedule);
  drafts.store.subscribe((next, prev) => {
    if (Object.keys(next).length === Object.keys(prev).length && Object.entries(next).every(([k, d]) => prev[k]?.text === d.text && prev[k].chips === d.chips && prev[k].attached === d.attached)) return;
    schedule();
  });
  return () => {
    if (timer !== undefined) write();
  };
}

/**
 * Another tab's or window's words, as its storage writes say (the `storage` event, never fired in the window that
 * wrote): a project's words it changed (sent, cleared, typed) replace this one's, so a draft sent there doesn't wait
 * here to be sent twice, and so do its uploaded files. Projects it didn't change keep this one's, and so does a file
 * still on its way up from here. Returns the unsubscribe.
 */
export function followDrafts(drafts: Drafts, target: Pick<Window, "addEventListener" | "removeEventListener">): () => void {
  const on = (e: StorageEvent) => {
    if (e.key !== STORAGE_KEY) return;
    const before = readSaved({ getItem: () => e.oldValue });
    const after = readSaved({ getItem: () => e.newValue });
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (JSON.stringify(before[k]) === JSON.stringify(after[k])) continue;
      const { text, chips, files } = unpack(after[k] ?? "");
      drafts.set(k, (d) => {
        const words = d.text === text && JSON.stringify(d.chips) === JSON.stringify(chips) ? {} : { text, chips, mentions: undefined };
        const attached = JSON.stringify(savedFiles(d.attached)) === JSON.stringify(files) ? d.attached : drafts.merged(d.attached, files);
        return attached === d.attached && !("text" in words) ? d : { ...d, ...words, attached };
      });
    }
  };
  target.addEventListener("storage", on);
  return () => target.removeEventListener("storage", on);
}

const all = new WeakMap<object, Drafts>();
/** Each hub's drafts in this window, with its flush. */
const held = new Map<Drafts, () => void>();

/** Writes any unsaved words now: before the app restarts itself (an update). Quitting flushes on its own. */
const flushDrafts = (): void => {
  for (const flush of held.values()) flush();
};

/** A box's project: a question's own box (inbox/on.ts ComposerAim) is `project#item`. */
const projectOf = (key: string): string => key.split("#", 1)[0] ?? key;

/**
 * A hub left the app (signed out of, removed, another paired in its place): the words and files kept for its projects
 * go with it, from every box and from `storage`, whether a chat was opened or not. They are kept by project alone, so
 * what stays is named: those of `stay`, the projects of the hubs still here.
 */
export function leaveDrafts(stay: ReadonlySet<string>, storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = window.localStorage, boxes: ReadonlyMap<Drafts, () => void> = held): void {
  for (const [drafts, flush] of boxes) {
    for (const key of new Set([...Object.keys(drafts.store.getState()), ...Object.keys(drafts.allTexts())])) if (!stay.has(projectOf(key))) drafts.set(key, () => emptyDraft);
    flush();
  }
  try {
    const saved = Object.entries(readSaved(storage));
    const kept = saved.filter(([key]) => stay.has(projectOf(key)));
    if (kept.length === saved.length) return;
    if (kept.length === 0) storage.removeItem(STORAGE_KEY);
    else storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage off: nothing is kept there.
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushDrafts);
  window.addEventListener("beforeunload", flushDrafts);
}

export const useDrafts = (): Drafts => draftsOf(useDataLayer());

/** A hub's drafts in this window. */
export function draftsOf(layer: DataLayer): Drafts {
  let d = all.get(layer);
  if (d === undefined) {
    d = createDrafts(layer, readSaved(window.localStorage));
    held.set(d, persistDrafts(d, window.localStorage));
    followDrafts(d, window);
    all.set(layer, d);
    const made = d;
    // A file the workspace doesn't have yet outlives no restart: the app and the web page wait for it before an update.
    holdOnReload(() => made.busy() || Object.values(made.store.getState()).some((x) => !x.attached.every(isUploaded)));
  }
  return d;
}

/**
 * The slice of a project's draft that affects the composer's rendered React tree. During plain prose typing (no `@`,
 * no `$`, no mentions, no error, and sendability unchanged), every field stays identical so `ChatComposer` skips
 * re-rendering completely while the native `<textarea>` handles keystrokes directly.
 */
export interface ComposerDraftView {
  readonly chips: readonly DraftChip[] | undefined;
  /** Live text when `@`, `$`, or structured mentions are active; empty string during plain-prose fast typing. */
  readonly liveText: string;
  readonly hasAt: boolean;
  readonly hasDollar: boolean;
  readonly sendable: boolean;
  readonly attached: readonly Attached[];
  readonly mentions: readonly DraftMention[] | undefined;
  readonly pendingMentions: readonly ChatMention[] | undefined;
  readonly error: string | undefined;
  /** Bumps only when text changed outside typing (send, recall, restore, mention/skill pick, cross-tab sync). */
  readonly rev: number;
}

export function useComposerDraft(key: string): [ComposerDraftView, (next: (now: Draft) => Draft) => void, Drafts] {
  const drafts = useDrafts();
  const prev = useRef<{ key: string; view: ComposerDraftView } | null>(null);
  const view = useStore(drafts.store, (s) => {
    const d = s[key] ?? emptyDraft;
    const text = d.text;
    const hasAt = text.includes("@");
    const hasDollar = text.includes("$");
    const hasMentions = (d.mentions?.length ?? 0) > 0 || (d.pendingMentions?.length ?? 0) > 0;
    const liveText = hasAt || hasDollar || hasMentions || d.chips?.length ? text : "";
    const trimmedLen = text.trim().length;
    const sendable = (trimmedLen > 0 || d.attached.length > 0) && trimmedLen <= CHAT_TEXT_MAX;
    const rev = drafts.externalRev(key);
    const cached = prev.current;
    if (
      cached !== null &&
      cached.key === key &&
      cached.view.liveText === liveText &&
      cached.view.hasAt === hasAt &&
      cached.view.hasDollar === hasDollar &&
      cached.view.sendable === sendable &&
      cached.view.attached === d.attached &&
      cached.view.mentions === d.mentions &&
      cached.view.chips === d.chips &&
      cached.view.pendingMentions === d.pendingMentions &&
      cached.view.error === d.error &&
      cached.view.rev === rev
    ) {
      return cached.view;
    }
    const next: ComposerDraftView = {
      liveText,
      hasAt,
      hasDollar,
      sendable,
      attached: d.attached,
      mentions: d.mentions,
      chips: d.chips,
      pendingMentions: d.pendingMentions,
      error: d.error,
      rev,
    };
    prev.current = { key, view: next };
    return next;
  });
  const set = useCallback((next: (now: Draft) => Draft) => drafts.set(key, next), [drafts, key]);
  return [view, set, drafts];
}
