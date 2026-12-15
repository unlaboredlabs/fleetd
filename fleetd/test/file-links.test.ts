import { afterAll, expect, test } from "bun:test";
import { put } from "../src/hub/intake/attachments.ts";
import { FILE_LINK_MS, link, serveFile } from "../src/hub/intake/file_links.ts";
import type { RouteContext } from "../src/hub/http/route.ts";
import { build } from "../src/hub/serve/index.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { ToolError } from "../src/shared/errors.ts";
import { hubHome } from "./helpers.ts";
import { intakeHub } from "./intake-kit.ts";
import { key } from "./work-kit.ts";

const home = hubHome();
const { hub } = build(home.dir, { host: "127.0.0.1", port: 0 });
afterAll(() => {
  hub.db.close();
  home.done();
});

const me = key("operate", { human: true, name: "k1", machines: ["devbox"] });
const app: ProjectRef = { machineId: "devbox", projectId: "app" };
const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString("base64");

const fileId = async () => (await put(hub, me, { name: "launch video.zip", mime: "application/zip", dataB64: zip })).attachmentId;

test("a link stops working once it expires, and a made-up one never works", async () => {
  // A hub of its own, whose clock the test moves.
  const r = intakeHub();
  try {
    const id = (await put(r.hub, me, { name: "a.zip", mime: "application/zip", dataB64: zip })).attachmentId;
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
