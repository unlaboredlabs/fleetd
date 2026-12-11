// A chat's file opened on this computer: main reads it from the hub, writes it under a name of its type in a folder of
// its own, and opens that; a hub that can't give it, or an app that won't open it, says why. A picture's download
// button saves the hub's own bytes to the Downloads folder, never over a file there, and a write that fails says why;
// Copy image puts it on the clipboard as a PNG. A file the workspace links to comes over plain HTTP, streamed with its
// progress and on from where a cut stopped; one it doesn't, or whose link gives nothing, comes in pieces as before.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";

const opened: string[] = [];
let openFails = "";
const shown: string[] = [];
/** What was put on the clipboard: each item's types and bytes. */
const copied: Array<Record<string, Buffer>> = [];
/** The pictures main decodes, by their bytes as text; any other is one it can't. */
const DECODES: Record<string, string> = { "jpeg bytes": "png of the jpeg" };
vi.mock("electron", () => ({
  app: { getPath: () => "/nowhere" },
  BrowserWindow: { fromWebContents: () => null },
  dialog: { showSaveDialog: vi.fn() },
  shell: {
    openPath: (path: string) => {
      opened.push(path);
      return Promise.resolve(openFails);
    },
    showItemInFolder: (path: string) => void shown.push(path),
  },
  ClipboardItem: class {
    constructor(readonly items: Record<string, Blob>) {}
  },
  clipboard: {
    write: async (items: ReadonlyArray<{ items: Record<string, Blob> }>) => {
      for (const item of items) {
        const entries = await Promise.all(Object.entries(item.items).map(async ([type, blob]) => [type, Buffer.from(await blob.arrayBuffer())] as const));
        copied.push(Object.fromEntries(entries));
      }
    },
  },
  nativeImage: {
    createFromBuffer: (bytes: Buffer) => {
      const png = DECODES[bytes.toString()];
      return { isEmpty: () => png === undefined, toPNG: () => Buffer.from(png ?? "") };
    },
  },
}));

const { downloadFile, openFile, showDownloaded } = await import("./files");
const { READ_PIECE_BYTES } = await import("../shared/transfer");

const request = { projectRef: { machineId: "devbox", projectId: "ivy" }, attachmentId: "F7" };
const dir = mkdtempSync(join(tmpdir(), "fleetd-files-test-"));

afterEach(() => {
  opened.length = 0;
  shown.length = 0;
  copied.length = 0;
  openFails = "";
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("opens a script as text, never as itself", async () => {
  const py = () => Promise.resolve({ ok: true as const, output: { name: "tool.py", mime: "text/plain", dataB64: Buffer.from("print(1)").toString("base64") } });
  expect(await openFile({ call: py }, request, dir)).toEqual({ ok: true });
  expect(basename(opened[0] ?? "")).toBe("tool.py.txt");
});

const hubFile = (name: string, mime: string, bytes: Buffer) => () => Promise.resolve({ ok: true as const, output: { name, mime, bytes: bytes.length, dataB64: bytes.toString("base64") } });

it("joins a picture the hub sends in pieces into the same bytes", async () => {
  const downloads = join(dir, "downloads-pieces");
  const bytes = randomBytes(READ_PIECE_BYTES * 2 + 77);
  const call = (_tool: string, input: unknown) => {
    const { offset, length } = input as { offset: number; length: number };
    return Promise.resolve({ ok: true as const, output: { name: "shot.png", mime: "image/png", bytes: bytes.length, offset, dataB64: bytes.subarray(offset, offset + length).toString("base64") } });
  };
  expect(await downloadFile({ call }, request, downloads)).toMatchObject({ ok: true, name: "shot.png" });
  expect(readFileSync(join(downloads, "shot.png")).equals(bytes)).toBe(true);
});

it("adds a number when the name is taken, and never writes over a file", async () => {
  const downloads = join(dir, "downloads-taken");
  mkdirSync(downloads);
  writeFileSync(join(downloads, "pebble.png"), "mine");
  const call = hubFile("pebble.png", "image/png", Buffer.from("first"));
  expect(await downloadFile({ call }, request, downloads)).toEqual({ ok: true, path: join(downloads, "pebble (1).png"), name: "pebble (1).png" });
  expect(await downloadFile({ call: hubFile("pebble.png", "image/png", Buffer.from("second")) }, request, downloads)).toMatchObject({ ok: true, name: "pebble (2).png" });
  expect(readdirSync(downloads).sort()).toEqual(["pebble (1).png", "pebble (2).png", "pebble.png"]);
  expect(readFileSync(join(downloads, "pebble.png"), "utf8")).toBe("mine");
  expect(readFileSync(join(downloads, "pebble (1).png"), "utf8")).toBe("first");
  expect(readFileSync(join(downloads, "pebble (2).png"), "utf8")).toBe("second");
});

it("says why when the write fails, and leaves nothing behind", async () => {
  const downloads = join(dir, "downloads-fails");
  // A name longer than a folder takes: the folder is there, and the write itself fails.
  const long = `${"a".repeat(300)}.png`;
  const out = await downloadFile({ call: hubFile(long, "image/png", Buffer.from("x")) }, request, downloads);
  expect(out.ok ? "" : out.message).toMatch(/^The file couldn't be saved: .*ENAMETOOLONG/u);
  expect(readdirSync(downloads)).toEqual([]);
  // No folder to write in (a file stands where it would be): said too.
  writeFileSync(join(dir, "not-a-folder"), "");
  const nowhere = await downloadFile({ call: hubFile("pebble.png", "image/png", Buffer.from("x")) }, request, join(dir, "not-a-folder", "downloads"));
  expect(nowhere.ok ? "" : nowhere.message).toMatch(/^The file couldn't be saved: .*(ENOTDIR|EEXIST)/u);
  // And a hub that can't give it.
  const refused = () => Promise.resolve({ ok: false as const, error: { code: "not_found", message: "No attachment F7 in this bot." } });
  expect(await downloadFile({ call: refused }, request, downloads)).toEqual({ ok: false, message: "The file couldn't be read: No attachment F7 in this bot." });
});

it("shows only a file it saved in its folder", async () => {
  const downloads = join(dir, "downloads-shown");
  const out = await downloadFile({ call: hubFile("pebble.png", "image/png", Buffer.from("x")) }, request, downloads);
  if (!out.ok) throw new Error(out.message);
  expect(showDownloaded(out.path)).toEqual({ ok: true });
  expect(shown).toEqual([out.path]);
  expect(showDownloaded("/etc/passwd")).toEqual({ ok: false, message: "fleetd didn't save that file." });
  expect(shown).toEqual([out.path]);
});

/** A workspace that links its file at files/<token>: each call of attachment_link a fresh token. */
const linking = (bytes: Buffer, name = "launch.zip") => {
  const asked: string[] = [];
  const call = (tool: string, input: unknown) => {
    asked.push(tool);
    if (tool === "attachment_link") {
      const n = asked.filter((t) => t === tool).length;
      return Promise.resolve({ ok: true as const, output: { attachmentId: "F7", name, mime: "application/zip", bytes: bytes.length, url: `files/t${String(n)}`, expiresAtMs: 1 } });
    }
    const { offset, length } = input as { offset: number; length: number };
    return Promise.resolve({ ok: true as const, output: { name, mime: "application/zip", bytes: bytes.length, offset, dataB64: bytes.subarray(offset, offset + length).toString("base64") } });
  };
  return { call, asked };
};
/** A body that gives `chunks`, then is cut when `cut`. */
const body = (chunks: Buffer[], cut = false) =>
  new ReadableStream<Uint8Array>({
    pull(c) {
      const next = chunks.shift();
      if (next !== undefined) c.enqueue(new Uint8Array(next));
      else if (cut) c.error(new Error("socket hang up"));
      else c.close();
    },
  });
const BASE = "ws://hub.example/app";
const noWait = () => Promise.resolve();

it("streams a linked file to disk with its progress, and goes on from where a cut stopped", async () => {
  const downloads = join(dir, "downloads-link");
  const bytes = randomBytes(300_000);
  const { call, asked } = linking(bytes);
  const fetched: Array<{ url: string; range: string | undefined }> = [];
  const fetch = (url: string, init: RequestInit) => {
    const range = (init.headers as Record<string, string> | undefined)?.["range"];
    fetched.push({ url, range });
    // The first answer is cut after 100 kB; the next goes on from there.
    return Promise.resolve(
      range === undefined
        ? new Response(body([bytes.subarray(0, 50_000), bytes.subarray(50_000, 100_000)], true), { status: 200 })
        : new Response(body([bytes.subarray(100_000)]), { status: 206 }),
    );
  };
  const heard: Array<[number, number]> = [];
  const out = await downloadFile({ call, base: BASE, fetch, wait: noWait, progress: (done, total) => void heard.push([done, total]) }, request, downloads);
  expect(out).toEqual({ ok: true, path: join(downloads, "launch.zip"), name: "launch.zip" });
  expect(readFileSync(join(downloads, "launch.zip")).equals(bytes)).toBe(true);
  expect(readdirSync(downloads)).toEqual(["launch.zip"]);
  expect(fetched).toEqual([
    { url: "http://hub.example/files/t1", range: undefined },
    { url: "http://hub.example/files/t1", range: "bytes=100000-" },
  ]);
  expect(heard).toEqual([
    [50_000, 300_000],
    [100_000, 300_000],
    [300_000, 300_000],
  ]);
  expect(asked).toEqual(["attachment_link"]);
});

it("asks for a fresh link when one expires mid-way", async () => {
  const downloads = join(dir, "downloads-expired");
  const bytes = randomBytes(1000);
  const { call, asked } = linking(bytes);
  const fetched: string[] = [];
  const fetch = (url: string, init: RequestInit) => {
    const range = (init.headers as Record<string, string> | undefined)?.["range"];
    fetched.push(`${url} ${range ?? ""}`.trim());
    if (range === undefined) return Promise.resolve(new Response(body([bytes.subarray(0, 400)], true), { status: 200 }));
    if (url.endsWith("t1")) return Promise.resolve(new Response("This file link has expired.", { status: 404 }));
    return Promise.resolve(new Response(body([bytes.subarray(400)]), { status: 206 }));
  };
  expect(await downloadFile({ call, base: BASE, fetch, wait: noWait }, request, downloads)).toMatchObject({ ok: true });
  expect(readFileSync(join(downloads, "launch.zip")).equals(bytes)).toBe(true);
  expect(fetched).toEqual(["http://hub.example/files/t1", "http://hub.example/files/t1 bytes=400-", "http://hub.example/files/t2 bytes=400-"]);
  expect(asked).toEqual(["attachment_link", "attachment_link"]);
});

it("reads the file in pieces when its link gives nothing, or the workspace gives none", async () => {
  const bytes = randomBytes(READ_PIECE_BYTES + 5);
  const unreachable = linking(bytes);
  const refused = () => Promise.reject(new TypeError("fetch failed"));
  const heard: number[] = [];
  const a = await downloadFile({ ...unreachable, base: BASE, fetch: refused, wait: noWait, progress: (done, total) => void heard.push(done / total) }, request, join(dir, "downloads-unreachable"));
  if (!a.ok) throw new Error(a.message);
  expect(readFileSync(a.path).equals(bytes)).toBe(true);
  expect(unreachable.asked).toEqual(["attachment_link", "attachment_get", "attachment_get"]);
  expect(heard.at(-1)).toBe(1);

  // An older hub or cloud: no such tool, as its socket says it (not_found), which is no reason to say the file is gone.
  const older = linking(bytes);
  const call = (tool: string, input: unknown) =>
    tool === "attachment_link"
      ? Promise.resolve({ ok: false as const, error: { code: "not_found", message: "No tool attachment_link.", fix: "Use a tool name from the workspace's MCP tool list." } })
      : older.call(tool, input);
  const b = await downloadFile({ call, base: BASE, fetch: refused }, request, join(dir, "downloads-older"));
  if (!b.ok) throw new Error(b.message);
  expect(readFileSync(b.path).equals(bytes)).toBe(true);
});

it("stops when cancelled, leaving nothing behind", async () => {
  const downloads = join(dir, "downloads-cancelled");
  const bytes = randomBytes(10_000);
  const { call } = linking(bytes);
  const abort = new AbortController();
  // The first 1000 bytes, then nothing until the request is aborted.
  const fetch = (_url: string, init: RequestInit) => {
    let first = true;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (first) {
          first = false;
          c.enqueue(new Uint8Array(bytes.subarray(0, 1000)));
          return;
        }
        return new Promise<void>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
      },
    });
    return Promise.resolve(new Response(stream, { status: 200 }));
  };
  const out = await downloadFile({ call, base: BASE, fetch, wait: noWait, signal: abort.signal, progress: () => abort.abort() }, request, downloads);
  expect(out).toEqual({ ok: false, message: "Cancelled.", cancelled: true });
  expect(readdirSync(downloads)).toEqual([]);
});
