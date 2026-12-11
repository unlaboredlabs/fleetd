// hub/intake/file_links: attachment_link hands a caller who may read a chat file a URL of its own for a few minutes,
// and GET /files/{token} streams the file with its Content-Length, from a byte on with Range.
import { afterAll, expect, test } from "bun:test";
import { put } from "../src/hub/intake/attachments.ts";
import { FILE_LINK_MS, link, rangeOf, serveFile } from "../src/hub/intake/file_links.ts";
import type { RouteContext } from "../src/hub/http/route.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { build } from "../src/hub/serve/index.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { ToolError } from "../src/shared/errors.ts";
import { hubHome } from "./helpers.ts";
import { intakeHub } from "./intake-kit.ts";
import { key } from "./work-kit.ts";

const home = hubHome();
const { hub, tools } = build(home.dir, { host: "127.0.0.1", port: 0 });
const server = serve(hub, tools, 0);
afterAll(async () => {
  await stop(server);
  hub.db.close();
  home.done();
});

const me = key("operate", { human: true, name: "k1", machines: ["devbox"] });
const app: ProjectRef = { machineId: "devbox", projectId: "app" };
/** A zip's bytes: its header, then 3 MB that count up, so any byte's place is known. */
const zip = new Uint8Array(3_000_000);
zip.set([0x50, 0x4b, 0x03, 0x04]);
for (let i = 4; i < zip.length; i++) zip[i] = i % 251;

const fileId = async () => (await put(hub, me, { name: "launch video.zip", mime: "application/zip", dataB64: Buffer.from(zip).toString("base64") })).attachmentId;
const at = (url: string) => new URL(url, `http://127.0.0.1:${server.port}/app`).href;

test("a link fetches the file with its length, and from a byte on", async () => {
  const id = await fileId();
  // The hub's clock is real here: the link's few minutes start at a moment between these two readings.
  const before = hub.clock.now();
  const out = link(hub, me, { projectRef: app, attachmentId: id });
  const after = hub.clock.now();
  expect([out.attachmentId, out.name, out.mime, out.bytes]).toEqual([id, "launch video.zip", "application/zip", zip.length]);
  expect(out.url).toMatch(/^files\/[0-9a-f]{64}$/u);
  expect(out.expiresAtMs).toBeGreaterThanOrEqual(before + FILE_LINK_MS);
  expect(out.expiresAtMs).toBeLessThanOrEqual(after + FILE_LINK_MS);

  const whole = await fetch(at(out.url));
  expect(whole.status).toBe(200);
  expect(whole.headers.get("content-length")).toBe(String(zip.length));
  expect(whole.headers.get("accept-ranges")).toBe("bytes");
  expect(whole.headers.get("content-type")).toBe("application/octet-stream");
  expect(whole.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''launch%20video.zip");
  expect(new Uint8Array(await whole.arrayBuffer())).toEqual(zip);

  // A cut download goes on from where it stopped, with the same link.
  const rest = await fetch(at(out.url), { headers: { range: "bytes=2000000-" } });
  expect(rest.status).toBe(206);
  expect(rest.headers.get("content-range")).toBe(`bytes 2000000-${zip.length - 1}/${zip.length}`);
  expect(rest.headers.get("content-length")).toBe(String(zip.length - 2_000_000));
  expect(new Uint8Array(await rest.arrayBuffer())).toEqual(zip.subarray(2_000_000));

  const past = await fetch(at(out.url), { headers: { range: `bytes=${zip.length}-` } });
  expect(past.status).toBe(416);
  expect(past.headers.get("content-range")).toBe(`bytes */${zip.length}`);
  await past.body?.cancel();
});

test("a link stops working once it expires, and a made-up one never works", async () => {
  // A hub of its own, whose clock the test moves.
  const r = intakeHub();
  try {
    const id = (await put(r.hub, me, { name: "a.zip", mime: "application/zip", dataB64: Buffer.from(zip).toString("base64") })).attachmentId;
    const out = link(r.hub, me, { projectRef: app, attachmentId: id });
    const get = async (token: string) => (await serveFile(new Request("http://hub/x"), { hub: r.hub, params: { token } } as unknown as RouteContext))!;
    const token = out.url.slice("files/".length);
    expect((await get(token)).status).toBe(200);
    expect((await get("0".repeat(64))).status).toBe(404);
    r.clock.ms += FILE_LINK_MS - 1;
    expect((await get(token)).status).toBe(200);
    r.clock.ms += 1;
    const expired = await get(token);
    expect(expired.status).toBe(404);
    expect(await expired.text()).toContain("expired");
  } finally {
    r.home.done();
  }
});

test("a link is given only to a caller who may read the file", async () => {
  const id = await fileId();
  const refusal = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      if (error instanceof ToolError) return error.code;
      throw error;
    }
    return "given";
  };
  // Another key, and the file is shown in no bot: not found. Another machine's bot: forbidden.
  expect(refusal(() => link(hub, key("read", { human: true, name: "k2", machines: ["devbox"] }), { projectRef: app, attachmentId: id }))).toBe("not_found");
  expect(refusal(() => link(hub, me, { projectRef: { machineId: "laptop", projectId: "app" }, attachmentId: id }))).toBe("forbidden");
  expect(refusal(() => link(hub, me, { projectRef: app, attachmentId: "F999" }))).toBe("not_found");
});

test("a Range header is read as one range of the file, or the whole file", () => {
  expect(rangeOf(null, 100)).toBeUndefined();
  expect(rangeOf("bytes=10-", 100)).toEqual({ from: 10, to: 99 });
  expect(rangeOf("bytes=10-19", 100)).toEqual({ from: 10, to: 19 });
  expect(rangeOf("bytes=90-200", 100)).toEqual({ from: 90, to: 99 });
  expect(rangeOf("bytes=-30", 100)).toEqual({ from: 70, to: 99 });
  expect(rangeOf("bytes=-300", 100)).toEqual({ from: 0, to: 99 });
  expect(rangeOf("bytes=100-", 100)).toBeNull();
  expect(rangeOf("bytes=20-10", 100)).toBeNull();
  expect(rangeOf("bytes=-0", 100)).toBeNull();
  // Several ranges, another unit, or nothing at all: the whole file.
  expect(rangeOf("bytes=0-1,5-6", 100)).toBeUndefined();
  expect(rangeOf("items=0-1", 100)).toBeUndefined();
  expect(rangeOf("bytes=-", 100)).toBeUndefined();
});
