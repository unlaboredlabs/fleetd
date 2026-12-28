import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { importSpace } from "../../src/plugs/transfer.ts";
import { importBounds } from "../../src/transfer/import.ts";
import { importsUnderWay } from "../../src/transfer/work.ts";
import { BASE_DOMAIN, envPatch, noExtraBot, personKey, startOne, stopCluster, team, waitUntil } from "../harness.ts";
import { exportOf, fillHub, open, place } from "./kit.ts";

const hub = place();
const restore = envPatch({ OBJECTS_DIR: join(hub.dir, "files") });
const GiB = 1024 ** 3;
let cluster: Awaited<ReturnType<typeof startOne>>;
let id: string;
let headers: Record<string, string>;
beforeAll(async () => {
  cluster = await startOne();
  id = await team(cluster.db, "moving");
  await noExtraBot(cluster.db, id);
  const owner = await personKey(cluster.db, id, "Ada", "P-ada");
  headers = { host: `moving.${BASE_DOMAIN}`, authorization: `Bearer ${owner}` };
});
afterAll(async () => {
  importSpace.fill(() => undefined);
  await stopCluster(cluster?.db, cluster?.one);
  restore();
  hub.done();
});
const request = (path: string, method = "GET", body?: string | Blob) =>
  fetch(`http://127.0.0.1:${cluster.one.httpPort}/transfer/v1/${path}`, { method, headers, body });
async function begin() {
  const response = await request("imports", "POST");
  expect(response.status).toBe(201);
  return (await response.json()) as { runId: string; maxBytes: number };
}

test("only a whole, nonnegative disk measurement changes the shared limit", async () => {
  const check = async () => ((await (await request("imports/check")).json()) as { maxBytes: number }).maxBytes;
  expect(await check()).toBe(5 * GiB);
  for (const bad of [NaN, Infinity, -1, 7 * GiB + 0.5, Number.MAX_SAFE_INTEGER + 1, undefined]) {
    importSpace.fill(() => bad);
    expect(await check()).toBe(5 * GiB);
  }
  importSpace.fill(() => { throw new Error("no reading"); });
  const { maxBytes, runId } = await begin();
  expect(maxBytes).toBe(5 * GiB);
  // Start one byte short, then send the last byte and one beyond it.
  await cluster.db.admin`update transfer_runs set bytes = ${maxBytes - 1} where run_id = ${runId}`;
  expect((await request(`imports/${runId}/1`, "PUT", "x")).status).toBe(200);
  expect((await request(`imports/${runId}/2`, "PUT", "x")).status).toBe(413);
  importSpace.fill(() => 6 * GiB);
  expect((await request(`imports/${runId}/2`, "PUT", "x")).status).toBe(200);
  expect((await request(`imports/${runId}`, "DELETE")).status).toBe(204);
  importSpace.fill(() => 0);
  expect(await check()).toBe(0);
});

test("the disk is measured again for each piece, including a replacement", async () => {
  let available = 7 * GiB;
  importSpace.fill(() => available);
  const { maxBytes, runId } = await begin();
  expect(maxBytes).toBe(available);
  const path = `imports/${runId}`;
  expect((await request(`${path}/1`, "PUT", "abc")).status).toBe(200);
  importSpace.fill((_, uploaded) => uploaded === 4 ? 3 : available);
  expect((await request(`${path}/2`, "PUT", "x")).status).toBe(413);
  expect(await (await request(`runs/${runId}`)).json()).toMatchObject({ bytes: 3, pieces: 1 });
  available = 3;
  expect((await request(`${path}/1`, "PUT", "abc")).status).toBe(200);
  const over = await request(`${path}/2`, "PUT", "x");
  expect(over.status).toBe(413);
  expect(await over.json()).toMatchObject({ reason: "too_large", message: expect.stringContaining("disk space") });
  expect((await request(path, "DELETE")).status).toBe(204);
});

test("losing disk space during the load rolls back rows and files, and the same export can be tried again", async () => {
  const source = await open(hub);
  try {
    await fillHub(hub, source);
  } finally {
    source.close();
  }
  await exportOf(hub, { secrets: false });
  const { db, one } = cluster;
  const bounds = importBounds(one.service);
  let available = 8 * GiB;
  importSpace.fill(() => available);
  const load = async () => {
    const { runId } = await begin();
    const path = `imports/${runId}`;
    expect((await request(`${path}/1`, "PUT", Bun.file(hub.file))).status).toBe(200);
    expect((await request(`${path}/start`, "POST")).status).toBe(202);
    await waitUntil(async () => {
      await one.jobs();
      const [run] = await db.admin`select state from transfer_runs where run_id = ${runId}`;
      return ["done", "failed"].includes(run?.state) && !importsUnderWay(one.service).length;
    }, "the import to finish");
    return (await request(`runs/${runId}`)).json();
  };
  // A small stand-in for the shared row limit. Only a valid disk reading replaces it.
  bounds.unpackedMax = 1024;
  available = Infinity;
  expect(await load()).toMatchObject({ state: "failed", error: { reason: "too_large", message: expect.stringContaining("1024 bytes of rows") } });
  available = 8 * GiB;
  bounds.landed = () => { available = 0; };
  expect(await load()).toMatchObject({ state: "failed", error: { reason: "too_large", message: expect.stringContaining("disk space") } });
  for (const table of ["projects", "events", "stored_objects", "transfer_moving"]) {
    expect(await db.admin.unsafe(`select 1 from ${table} where team_id = $1`, [id])).toHaveLength(0);
  }
  available = 8 * GiB;
  bounds.landed = () => {};
  expect(await load()).toMatchObject({ state: "done" });
});
