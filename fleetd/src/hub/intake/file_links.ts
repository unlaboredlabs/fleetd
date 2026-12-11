// A chat file over plain HTTP: `attachment_link` gives a caller who may read it a URL of its own for a few minutes,
// `files/<token>` (relative to the /app address the app dialled, so a hub behind a path keeps it), and `GET
// /files/{token}` streams the file from disk with its Content-Length, from a byte on with Range. The app saves a 20 MB
// file at the link's speed, its progress counted, where attachment_get's base64 pieces over the socket took a round
// trip per half MiB and a third more bytes. The token is the way in, as a share link's code is: 32 random bytes, kept
// in memory only, any number of GETs until it expires (a cut download goes on from where it stopped), and a hub
// restart forgets it, the app then asking again.
import { existsSync, statSync } from "node:fs";
import type { AttachmentLinkInput, AttachmentLinkOutput } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import type { Route } from "../http/route.ts";
import { readable } from "./attachments.ts";

/** How long a link works: long enough to start a download, short enough that one copied somewhere soon stops. */
export const FILE_LINK_MS = 5 * 60_000;

type Held = { path: string; name: string; untilMs: number };

/** The links handed out, by token. */
class FileLinks {
  private readonly byToken = new Map<string, Held>();
  put(token: string, held: Held, now: number): void {
    for (const [k, v] of this.byToken) if (v.untilMs <= now) this.byToken.delete(k);
    this.byToken.set(token, held);
  }
  get(token: string, now: number): Held | undefined {
    const held = this.byToken.get(token);
    return held && held.untilMs > now ? held : undefined;
  }
}
const fileLinks = (hub: Hub) => hub.area("intake.file_links", () => new FileLinks());

/** `attachment_link`: a URL the caller fetches the file from, as attachment_get would read it. */
export function link(hub: Hub, caller: Caller, input: AttachmentLinkInput): AttachmentLinkOutput {
  const r = readable(hub, caller, input);
  if (!existsSync(r.path)) throw r.gone();
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const now = hub.clock.now();
  const untilMs = now + FILE_LINK_MS;
  fileLinks(hub).put(token, { path: r.path, name: r.name, untilMs }, now);
  return { attachmentId: input.attachmentId, name: r.name, mime: r.mime, bytes: r.bytes, url: `files/${token}`, expiresAtMs: untilMs };
}

/**
 * The bytes a `Range` header asks for, of a file of `size`: one range, `from-`, `from-to` or `-last`. Undefined for
 * none, or one this doesn't serve (several ranges, another unit): the whole file then. Null for one past the end: 416.
 */
export function rangeOf(header: string | null, size: number): { from: number; to: number } | null | undefined {
  const m = header === null ? null : /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (!m) return undefined;
  const [, a = "", b = ""] = m;
  if (a === "" && b === "") return undefined;
  if (a === "") {
    const last = Number(b);
    return last === 0 || size === 0 ? null : { from: Math.max(0, size - last), to: size - 1 };
  }
  const from = Number(a);
  const to = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  return from >= size || to < from ? null : { from, to };
}

const plain = (status: number, text: string) => new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

/** `GET /files/{token}`: the linked file, streamed from disk. */
export const serveFile: Route = (req, ctx) => {
  const held = fileLinks(ctx.hub).get(ctx.params.token ?? "", ctx.hub.clock.now());
  if (!held) return plain(404, "This file link has expired. Open or download the file again from the chat.");
  let size: number;
  try {
    size = statSync(held.path).size;
  } catch {
    return plain(404, "This file is no longer in the workspace.");
  }
  const headers: Record<string, string> = {
    "content-type": "application/octet-stream",
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(held.name)}`,
    "accept-ranges": "bytes",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  };
  const range = rangeOf(req.headers.get("range"), size);
  if (range === null) return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${size}` } });
  const file = Bun.file(held.path);
  if (range === undefined) return new Response(file, { status: 200, headers: { ...headers, "content-length": String(size) } });
  return new Response(file.slice(range.from, range.to + 1), {
    status: 206,
    headers: { ...headers, "content-range": `bytes ${range.from}-${range.to}/${size}`, "content-length": String(range.to - range.from + 1) },
  });
};
