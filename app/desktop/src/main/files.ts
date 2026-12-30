// A chat's file opened or saved on this computer: main fetches it from the workspace itself, so its bytes never cross to
// the page, and keeps it under a name of its type (shared/files.ts), so opening it never runs it. A picture is saved the
// same way, straight to the Downloads folder, or copied to the clipboard.
//
// A file comes over plain HTTP where the workspace gives a link to it (attachment_link): streamed to disk as it comes,
// its progress counted against its length, and on from where it stopped when the link is cut. An older hub or cloud
// gives none, and the file is read as attachment_get's pieces over the socket (shared/transfer.ts), as before; so is one
// whose link gave no byte at all (an address this computer can't reach). Save asks where first, once the link has
// named the file, rather than after the whole file has come.

import { randomBytes } from "node:crypto";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { app, BrowserWindow, clipboard, ClipboardItem, nativeImage, shell, type WebContents } from "electron";

import { numberedName, openedFileName, safeFileName } from "../shared/files";
import { readFile, type Wait } from "../shared/transfer";
import { missingTool, type CallOutcome, type DownloadOutcome, type OpenOutcome, type SaveOutcome } from "../shared/hub";
import type { FileRequest } from "../shared/ipc";
import { showSaveDialog } from "./dialogs";
import { trustSystemCAs } from "./trust";

type Call = (tool: string, input: unknown, timeoutMs?: number) => Promise<CallOutcome>;
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
/** The bytes come so far, of `total`. */
export type Progress = (done: number, total: number) => void;

/** How main reaches a workspace's files for one transfer. */
export type FileIO = {
  readonly call: Call;
  /** The workspace's /app address (ws:// or wss://), which a link's relative URL is read against. */
  readonly base?: string | null | undefined;
  readonly fetch?: Fetch | undefined;
  readonly progress?: Progress | undefined;
  /** Aborted: the person cancelled, and the transfer stops, leaving nothing behind. */
  readonly signal?: AbortSignal | undefined;
  readonly wait?: Wait | undefined;
};

type Failed = { readonly ok: false; readonly message: string; readonly cancelled?: true };
type Got = { readonly ok: true; readonly name: string; readonly mime: string; readonly bytes: Buffer } | Failed;
type Link = { readonly name: string; readonly mime: string; readonly bytes: number; readonly url: string };

const cancelled: Failed = { ok: false, message: "Cancelled.", cancelled: true };
const aborted = (io: FileIO) => io.signal?.aborted === true;
const sleep: Wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves when `signal` aborts; never, without one. */
const abortOf = (signal: AbortSignal | undefined) =>
  new Promise<typeof cancelled>((resolve) => {
    if (signal?.aborted === true) resolve(cancelled);
    signal?.addEventListener("abort", () => resolve(cancelled), { once: true });
  });

/** The file whole from attachment_get's pieces, its progress counted; given up at once when cancelled. */
const read = async (io: FileIO, request: FileRequest): Promise<Got> => {
  const ref = { projectRef: request.projectRef, attachmentId: request.attachmentId };
  const reading = readFile((tool, input, timeoutMs) => io.call(tool, input, timeoutMs), ref, (share) => io.progress?.(share, 1), io.wait);
  const got = await Promise.race([reading, abortOf(io.signal)]);
  if (!got.ok) return "cancelled" in got ? got : { ok: false, message: `The file couldn't be read: ${got.message}` };
  const out = got.file as { name?: unknown; mime?: unknown; dataB64?: unknown };
  if (typeof out.name !== "string" || typeof out.mime !== "string" || typeof out.dataB64 !== "string") return { ok: false, message: "The workspace sent no file." };
  return { ok: true, name: safeFileName(out.name, out.mime), mime: out.mime, bytes: Buffer.from(out.dataB64, "base64") };
};

/** A link's relative URL read against the /app address, as http(s); undefined for one that can't be fetched. */
export const linkUrl = (url: string, base: string | null | undefined): string | undefined => {
  try {
    const http = base === null || base === undefined ? undefined : base.replace(/^ws(s?):/iu, "http$1:");
    const resolved = http === undefined ? new URL(url) : new URL(url, http);
    return resolved.protocol === "https:" || resolved.protocol === "http:" ? resolved.href : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Where to fetch the file: undefined when the workspace gives no link (older, or the call failed on the way), so it is
 * read in pieces; a failure when the file isn't there for this person.
 */
const linkOf = async (io: FileIO, request: FileRequest): Promise<Link | Failed | undefined> => {
  const out = await io.call("attachment_link", { projectRef: request.projectRef, attachmentId: request.attachmentId });
  if (!out.ok) {
    const gone = !missingTool(out.error) && (out.error.code === "not_found" || out.error.code === "forbidden");
    return gone ? { ok: false, message: `The file couldn't be read: ${out.error.message}` } : undefined;
  }
  const o = out.output as { name?: unknown; mime?: unknown; bytes?: unknown; url?: unknown };
  if (typeof o.name !== "string" || typeof o.mime !== "string" || typeof o.bytes !== "number" || typeof o.url !== "string") return undefined;
  const url = linkUrl(o.url, io.base);
  return url === undefined ? undefined : { name: safeFileName(o.name, o.mime), mime: o.mime, bytes: o.bytes, url };
};

/** A link that gave no byte at all: the file is read in pieces instead. */
class NothingCame extends Error {}

/** How often a cut download goes on from where it stopped before it gives up, and the wait before each. */
export const RESUMES = 5;
const resumeWait = (n: number) => Math.min(2000, 500 * 2 ** n);

/**
 * Streams the linked file into `path`, counting its progress; after a cut, on from the byte it stopped at (Range), with
 * a fresh link when the old one has expired. Throws NothingCame when no byte came.
 */
const stream = async (io: FileIO, request: FileRequest, link: Link, path: string): Promise<void> => {
  const fetch = io.fetch ?? globalThis.fetch;
  const wait = io.wait ?? sleep;
  let url = link.url;
  let done = 0;
  let came = false;
  let tries = 0;
  const file = await open(path, "w", 0o600);
  try {
    for (;;) {
      try {
        if (url.startsWith("https:")) trustSystemCAs();
        const res = await fetch(url, { ...(io.signal === undefined ? {} : { signal: io.signal }), ...(done > 0 ? { headers: { range: `bytes=${String(done)}-` } } : {}) });
        if ((res.status === 403 || res.status === 404) && came) {
          // Expired since it started: a fresh link, and on from the same byte.
          await res.body?.cancel();
          const again = await linkOf(io, request);
          if (again === undefined || !("url" in again)) throw new Error(`The workspace answered ${String(res.status)}.`);
          url = again.url;
          throw new Error("The link expired.");
        }
        if (res.status === 200 && done > 0) {
          // A server that sends the whole file again: from its start.
          done = 0;
          await file.truncate(0);
        } else if (res.status !== 200 && !(res.status === 206 && done > 0)) {
          await res.body?.cancel();
          throw new Error(`The workspace answered ${String(res.status)}.`);
        }
        if (res.body === null) throw new Error("The workspace sent no file.");
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          await file.write(chunk, 0, chunk.length, done);
          done += chunk.length;
          came = true;
          if (done > link.bytes) throw new Error(`The workspace sent more than the file's ${String(link.bytes)} bytes.`);
          io.progress?.(done, link.bytes);
        }
        if (done === link.bytes) return;
        throw new Error(`The download stopped at ${String(done)} of ${String(link.bytes)} bytes.`);
      } catch (error) {
        if (aborted(io)) throw error;
        if (!came) throw new NothingCame(String(error));
        if (++tries > RESUMES) throw error;
        await wait(resumeWait(tries));
      }
    }
  } finally {
    await file.close();
  }
};

/**
 * The file into `path`: streamed from its link, or, when there is none or it gave nothing, read in pieces and written.
 * Nothing is left at `path` when it fails.
 */
const fetchInto = async (io: FileIO, request: FileRequest, link: Link | undefined, path: string): Promise<{ readonly ok: true } | Failed> => {
  try {
    if (link !== undefined) {
      try {
        await stream(io, request, link, path);
        return { ok: true };
      } catch (error) {
        if (!(error instanceof NothingCame) || aborted(io)) throw error;
      }
    }
    const got = await read(io, request);
    if (!got.ok) {
      await rm(path, { force: true });
      return got;
    }
    await writeFile(path, got.bytes, { mode: 0o600 });
    return { ok: true };
  } catch (error) {
    await rm(path, { force: true }).catch(() => undefined);
    if (aborted(io)) return cancelled;
    return { ok: false, message: `The file couldn't be saved: ${error instanceof Error ? error.message : String(error)}` };
  }
};

/** A file of its own beside `path` that a download goes to until it is whole, so a cut one never stands under its name. */
const partOf = (path: string) => join(dirname(path), `.fleetd-${randomBytes(6).toString("hex")}.download`);

/** Opens the file in this computer's app for its type, from a folder of its own in the temp directory. */
export const openFile = async (io: FileIO, request: FileRequest, dir = tmpdir()): Promise<OpenOutcome> => {
  const link = await linkOf(io, request);
  if (link !== undefined && !("url" in link)) return link;
  const folder = join(dir, "fleetd-files", randomBytes(8).toString("hex"));
  let path: string;
  let name: string;
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (link !== undefined) {
      name = link.name;
      path = join(folder, openedFileName(link.name, link.mime));
      const out = await fetchInto(io, request, link, path);
      if (!out.ok) return out;
    } else {
      const got = await read(io, request);
      if (!got.ok) return got;
      name = got.name;
      path = join(folder, openedFileName(got.name, got.mime));
      await writeFile(path, got.bytes, { mode: 0o600 });
    }
  } catch (error) {
    return { ok: false, message: `The file couldn't be written: ${String(error)}` };
  }
  const failed = await shell.openPath(path);
  return failed === "" ? { ok: true } : { ok: false, message: `${name} didn't open: ${failed}` };
};

/** Asks where to save the file, under its name; cancelled is a bare `{ ok: true }`: nothing to say. Saved, it says where, so
 * the page can offer to show it: opening its folder unasked would put another window over fleetd. */
export const saveFile = async (io: FileIO, request: FileRequest, sender: WebContents): Promise<SaveOutcome> => {
  const link = await linkOf(io, request);
  if (link !== undefined && !("url" in link)) return link;
  // No link: the file comes first, as its name does.
  const got = link === undefined ? await read(io, request) : undefined;
  if (got !== undefined && !got.ok) return got;
  const name = link?.name ?? (got?.ok === true ? got.name : "file");
  const win = BrowserWindow.fromWebContents(sender);
  const options = { title: "Save file", defaultPath: name };
  const picked = await showSaveDialog(win, options);
  if (picked.canceled || picked.filePath === "") return { ok: true };
  try {
    if (got?.ok === true) await writeFile(picked.filePath, got.bytes);
    else {
      // Into a file of its own beside the one picked, which it replaces once whole: one already there stays until then.
      const part = partOf(picked.filePath);
      const out = await fetchInto(io, request, link, part);
      if (!out.ok) return out;
      await rename(part, picked.filePath);
    }
    return savedAt(picked.filePath);
  } catch (error) {
    return { ok: false, message: `The file couldn't be saved: ${String(error)}` };
  }
};

/** What this run saved: the only paths the page may ask to see in their folder. */
const saved = new Set<string>();

/** A file saved where the person picked: where it is, so the page can offer to show it. */
export const savedAt = (path: string): SaveOutcome => {
  saved.add(path);
  return { ok: true, path, name: basename(path) };
};

/** Takes the first free name of `name`'s numbered ones in `dir` with an empty file, so none is ever written over. */
const claim = async (dir: string, name: string): Promise<{ readonly path: string; readonly name: string }> => {
  for (let n = 0; ; n++) {
    const numbered = numberedName(name, n);
    const path = join(dir, numbered);
    try {
      // Fails on a name that is taken, even one taken since the last look.
      await writeFile(path, "", { flag: "wx" });
      return { path, name: numbered };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
};

/**
 * Saves the file straight to the Downloads folder under its name, without asking: the workspace's own bytes, and a
 * number added to the name when it is taken, so nothing there is ever written over.
 */
export const downloadFile = async (io: FileIO, request: FileRequest, dir = app.getPath("downloads")): Promise<DownloadOutcome> => {
  const link = await linkOf(io, request);
  if (link !== undefined && !("url" in link)) return link;
  const got = link === undefined ? await read(io, request) : undefined;
  if (got !== undefined && !got.ok) return got;
  const name = link?.name ?? (got?.ok === true ? got.name : "file");
  let taken: { readonly path: string; readonly name: string } | undefined;
  try {
    await mkdir(dir, { recursive: true });
    taken = await claim(dir, name);
    if (got?.ok === true) await writeFile(taken.path, got.bytes);
    else {
      const part = partOf(taken.path);
      const out = await fetchInto(io, request, link, part);
      if (!out.ok) {
        await rm(taken.path, { force: true });
        return out;
      }
      await rename(part, taken.path);
    }
    saved.add(taken.path);
    return { ok: true, ...taken };
  } catch (error) {
    // A write that stopped part way (a full disk) leaves no half of a file behind.
    if (taken !== undefined) await rm(taken.path, { force: true }).catch(() => undefined);
    return { ok: false, message: `The file couldn't be saved: ${String(error)}` };
  }
};

/** Shows a file saveFile or downloadFile saved in its folder; any other path is refused. */
export const showSaved = (path: string): OpenOutcome => {
  if (!saved.has(path)) return { ok: false, message: "fleetd didn't save that file." };
  shell.showItemInFolder(path);
  return { ok: true };
};

/**
 * Puts the picture on the clipboard as a PNG of its own pixels, which is what apps paste. A PNG goes as it is; a JPEG is
 * decoded here first. A kind main can't decode (WebP and GIF, outside macOS) says so.
 */
export const copyImage = async (io: FileIO, request: FileRequest): Promise<OpenOutcome> => {
  const got = await read(io, request);
  if (!got.ok) return got;
  try {
    let png = got.bytes;
    if (got.mime !== "image/png") {
      const image = nativeImage.createFromBuffer(got.bytes);
      if (image.isEmpty()) return { ok: false, message: `This kind of image (${got.mime}) can't be copied. Save it instead.` };
      png = image.toPNG();
    }
    await copyPng(png);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: `The image couldn't be copied: ${String(error)}` };
  }
};


export const copyPng = (png: Uint8Array): Promise<void> =>
  clipboard.write([new ClipboardItem({ "image/png": new Blob([new Uint8Array(png)], { type: "image/png" }) })]);
