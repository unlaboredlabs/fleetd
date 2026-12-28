import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AttachmentGetOutput, AttachmentPutOutput } from "fleetd/contracts";
import { storageUsed } from "../../src/artifacts/objects.ts";
import type { Instance } from "../../src/instance.ts";
import * as plugs from "../../src/plugs/machines.ts";
import { key, mcpClient, project, type TestDb, team, envPatch, startOne, stopCluster } from "../harness.ts";
import { standIn } from "../stand_in.ts";
import { clock, NOW, until } from "../link/fixtures.ts";
import { screenshot } from "./pictures.ts";
import { s3StandIn } from "./s3.ts";

const SIDE = 720;

const s3 = s3StandIn();
let restoreEnv: () => void = () => {};
let db: TestDb;
let one: Instance;
let png: Uint8Array;

beforeAll(async () => {
  restoreEnv = envPatch(s3.env());
  clock.at = NOW;
  ({ db, one } = await startOne({ clock }));
  png = await screenshot(1600, 1000);
});
afterAll(async () => {
  await stopCluster(db, one);
  restoreEnv();
  s3.stop();
});

/** A person of a new team with a bot, and their upload of the picture (`bytes`). */
async function uploaded(name: string, bytes = png) {
  const t = await team(db, name);
  const bot = await project(db, t, "devbox", "bot-1");
  const person = await mcpClient([one.httpPort], name, await key(db, t, "desk", { role: "admin", human: true }));
  const put = (dataB64: string, file = "screen.png", mime = "image/png") => person.call<AttachmentPutOutput>("attachment_put", { name: file, mime, dataB64 });
  const picture = await put(Buffer.from(bytes).toString("base64"));
  const ask = (maxSide = SIDE) => person.call<AttachmentGetOutput>("attachment_get", { projectRef: bot.projectRef, attachmentId: picture.attachmentId, maxSide });
  const previewKey = `t/${t}/previews/${picture.sha256}/${SIDE}`;
  const rows = async () => (await db.admin<{ path: string }[]>`select path from stored_objects where team_id = ${t} and starts_with(path, 'previews/')`).map((r) => r.path);
  return { t, put, ask, previewKey, rows };
}

test("previews count toward no team's storage: a full workspace still gets them, and its people's uploads aren't refused over them", async () => {
  const u = await uploaded("preview-room");
  // Room for the picture and a small file, not for the picture's preview as well.
  const small = new Uint8Array(2_000).fill(65);
  using _ = standIn(plugs, "keepOf", async () => ({ recordingsDays: 30, capBytes: png.length + small.length + 100 }));
  const shown = await u.ask();
  expect(shown.preview).toBe(true);
  expect(Buffer.from(shown.dataB64, "base64").length).toBeGreaterThan(small.length + 100);
  await until(async () => s3.objects.has(u.previewKey) && (await u.rows()).length === 1, "the preview kept");
  await u.put(Buffer.from(small).toString("base64"), "notes.txt", "text/plain");
  expect(await storageUsed(one.service, u.t)).toBe(png.length + small.length);
});
