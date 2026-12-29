import { deflateSync } from "node:zlib";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AttachmentPutOutput, ProjectAvatarGetOutput, ProjectAvatarSetOutput } from "fleetd/contracts";
import { flush } from "../../src/artifacts/objects.ts";
import type { Instance } from "../../src/instance.ts";
import { s3StandIn } from "../artifacts/s3.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, envPatch, stopCluster } from "../harness.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };
const s3 = s3StandIn();

type Refused = { refused: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let person: Client;
let other: Client;
let restoreEnv: () => void = () => {};
const r = { machineId: "m1", projectId: "p1" };

beforeAll(async () => {
  restoreEnv = envPatch(s3.env());
  db = await database();
  a = await team(db, "a");
  const b = await team(db, "b");
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
  const ports = [one.httpPort, two.httpPort];
  person = await mcpClient(ports, "a", await key(db, a, "desk", { role: "admin", human: true }));
  other = await mcpClient(ports, "b", await key(db, b, "desk", { role: "admin", human: true }));
  await project(db, a, "m1", "p1");
});
afterAll(async () => {
  await stopCluster(db, one, two);
  restoreEnv();
  s3.stop();
});

/** A `side` × `side` PNG of one color. */
function png(side: number, rgb: [number, number, number]): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    Buffer.from(data).copy(out, 8);
    out.writeUInt32BE(Bun.hash.crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc(side * (1 + side * 3));
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) rows.set(rgb, y * (1 + side * 3) + 1 + x * 3);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", new Uint8Array())]);
}

test("a picture set from an upload on one instance is read on the other; its upload is gone; another team gets none", async () => {
  const put = await person.call<AttachmentPutOutput>("attachment_put", { name: "me.png", mime: "image/png", dataB64: Buffer.from(png(64, [200, 30, 30])).toString("base64") });
  const set = await person.call<ProjectAvatarSetOutput & Partial<Refused>>("project_avatar_set", { ...r, attachmentId: put.attachmentId });
  expect(set.refused).toBeUndefined();
  const id = set.project.avatar as string;
  expect(id).toMatch(/^[0-9a-f]{16}$/);
  const got = await person.call<ProjectAvatarGetOutput>("project_avatar_get", r);
  expect([got.avatar, got.mime]).toEqual([id, "image/jpeg"]);
  expect(Buffer.from(got.dataB64, "base64").subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  expect(await db.admin`select 1 from attachments where team_id = ${a}`).toEqual([]);
  // The upload's row went in the call's transaction, its bytes after it (src/artifacts/objects.ts).
  await flush(one.service, a);
  expect([...s3.objects.keys()].filter((k) => k.startsWith(`t/${a}/`))).toEqual([]);
  expect((await other.call<Refused>("project_avatar_get", r)).refused.code).toBe("not_found");
  // No attachment: the picture goes.
  const removed = await person.call<ProjectAvatarSetOutput>("project_avatar_set", r);
  expect(removed.project.avatar).toBeUndefined();
});
