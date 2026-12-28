import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { filePartPath, verifyExport } from "fleetd/hub/transfer/format";
import { tarEntries } from "fleetd/hub/transfer/tar";
import { flush, OBJECT_MAX_BYTES, objects } from "../../src/artifacts/objects.ts";
import { bundlePath, deleteSkill, skillBundles, skillsToCarry } from "../../src/artifacts/skills.ts";
import { importSpace } from "../../src/plugs/transfer.ts";
import { exportTeam } from "../../src/transfer/export.ts";
import { importBounds } from "../../src/transfer/import.ts";
import { importsUnderWay } from "../../src/transfer/work.ts";
import { BASE_DOMAIN, envPatch, noExtraBot, personKey, startOne, stopCluster, team, waitUntil } from "../harness.ts";
import { exportOf, fillHub, importInto, open, place } from "./kit.ts";

const hub = place();
const restore = envPatch({ OBJECTS_DIR: join(hub.dir, "files") });
const GiB = 1024 ** 3;
let cluster: Awaited<ReturnType<typeof startOne>>;
let id: string;
let headers: Record<string, string>;
beforeAll(async () => {
  cluster = await startOne();
  id = await useTeam("moving");
});
async function useTeam(name: string) {
  const id = await team(cluster.db, name);
  await noExtraBot(cluster.db, id);
  const owner = await personKey(cluster.db, id, "Ada", "P-ada");
  headers = { host: `${name}.${BASE_DOMAIN}`, authorization: `Bearer ${owner}` };
  return id;
}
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
  return (await response.json()) as { runId: string; maxBytes: number; pieceBytes: number };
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

async function load(file = Bun.file(hub.file)) {
  const { db, one } = cluster;
  const { runId, pieceBytes } = await begin();
  const path = `imports/${runId}`;
  for (let n = 0; n * pieceBytes < file.size; n++) {
    expect((await request(`${path}/${n + 1}`, "PUT", file.slice(n * pieceBytes, (n + 1) * pieceBytes))).status).toBe(200);
  }
  expect((await request(`${path}/start`, "POST")).status).toBe(202);
  await waitUntil(async () => {
    await one.jobs();
    const [run] = await db.admin`select state from transfer_runs where run_id = ${runId}`;
    return ["done", "failed"].includes(run?.state) && !importsUnderWay(one.service).length;
  }, "the import to finish", { tries: 2000 });
  return (await request(`runs/${runId}`)).json();
}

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

test("a local skill can span more than one object's worth of files", async () => {
  const source = place();
  const previous = headers;
  try {
    const teamId = await useTeam("assets");
    importSpace.fill(() => 50 * GiB);
    (await open(source)).close();
    const dir = join(source.home, "skills", "global", "assets");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: assets\ndescription: Files.\n---\n");
    const review = join(dir, "..", "review");
    mkdirSync(review);
    writeFileSync(join(review, "SKILL.md"), "---\nname: review\ndescription: Check.\n---\n");
    const hash = createHash("sha256").update("[");
    for (let i = 0; i < 10; i++) {
      const file = Buffer.alloc(20 * 1024 ** 2, i);
      const name = i === 9 ? 'f9"],["é.bin' : `f${i}.bin`;
      writeFileSync(join(dir, name), file);
      if (i) hash.update(",");
      hash.update(JSON.stringify([name, file.toString("base64")]));
    }
    const sha = hash.update("]").digest("hex");
    const original = await exportOf(source, { secrets: false });
    expect(await load(Bun.file(source.file))).toMatchObject({ state: "done" });
    const [skill] = await cluster.db.admin`select bundle_sha from skills where team_id = ${teamId} and name = 'assets'`;
    expect(skill?.bundle_sha).toBe(sha);
    const bundle = Bun.file(join(hub.dir, "files", "objects", "t", teamId, "skills", sha));
    expect(bundle.size).toBeGreaterThan(OBJECT_MAX_BYTES);
    const written = createHash("sha256");
    for await (const part of bundle.stream()) written.update(part);
    expect(written.digest("hex")).toBe(sha);

    const { service } = cluster.one;
    const store = objects(service, teamId);
    const carried = await service.db.transaction(teamId, (tx) => skillsToCarry(tx, []));
    // A folder can exceed the runtime's string limit. Its bundle must never be fetched whole.
    store.get = async () => { throw new Error("read the whole bundle"); };
    const launch = await skillBundles(store, carried);
    expect(launch.map((s) => s.name)).toEqual(["review"]);
    const exported = await exportTeam(service, teamId, async () => {});
    expect(exported.files.find((f) => f.area === "skills")).toEqual(original.files.find((f) => f.area === "skills"));
  } finally {
    headers = previous;
    source.done();
  }
}, 60_000);

test("a skill deleted during the attachment download is complete in the backup and both readers restore it", async () => {
  const source = place();
  const target = place();
  const previous = headers;
  try {
    const teamId = await useTeam("racing");
    importSpace.fill(() => 8 * GiB);
    const opened = await open(source);
    try {
      await fillHub(source, opened);
    } finally {
      opened.close();
    }
    await exportOf(source, { secrets: false });
    expect(await load(Bun.file(source.file))).toMatchObject({ state: "done" });

    const { service } = cluster.one;
    const chunks: Uint8Array[] = [];
    let downloading = false;
    let deleted = false;
    const summary = await exportTeam(service, teamId, async (chunk) => {
      if (downloading && !deleted) {
        deleted = await service.db.transaction(teamId, (tx) => deleteSkill(tx, teamId, objects(service, teamId, tx), "global", undefined, "lint"));
        await flush(service, teamId);
      }
      chunks.push(chunk.slice());
    }, { progress: (p) => { downloading = p.step === "files"; } });
    expect(deleted).toBe(true);
    expect(summary.skipped).toEqual([]);
    writeFileSync(target.file, Buffer.concat(chunks));
    const backup = Bun.file(target.file);
    const { manifest } = await verifyExport(backup.stream());
    expect(manifest.files.map((a) => a.area)).toEqual(["attachments", "recordings", "memory", "skills", "prompts"]);
    const paths = [];
    for await (const entry of tarEntries(backup.stream())) if (entry.path.startsWith("files/")) paths.push(entry.path);
    expect(paths).toEqual(manifest.files.flatMap((a) => a.files).map((_, i) => filePartPath(i + 1)));
    const skills = manifest.files.find((a) => a.area === "skills")!.files;
    expect(skills.map((f) => f.path)).toEqual(paths.slice(0, skills.length));
    expect(skills.map((f) => f.name)).toContain("global/lint/rules/style.txt");

    await importInto(target, target.file, { secrets: false });
    expect(readFileSync(join(target.home, "skills/global/lint/rules/style.txt"), "utf8")).toBe("no tabs\n");
    const restored = await useTeam("restored");
    expect(await load(backup)).toMatchObject({ state: "done" });
    const store = objects(service, restored);
    const carried = await service.db.transaction(restored, (tx) => skillsToCarry(tx, []));
    const lint = carried.find((s) => s.name === "lint")!;
    expect((await skillBundles(store, [lint]))[0]?.files).toContainEqual({ path: "rules/style.txt", text: "no tabs\n" });

    await store.drop(bundlePath(lint.bundleSha!));
    const partial = await exportTeam(service, restored, async () => {});
    expect(partial.skipped).toContain("files of the skill global/lint that the workspace's store no longer has");
    expect((await skillBundles(store, [lint]))[0]?.files).toEqual([{ path: "SKILL.md", text: lint.text }]);
  } finally {
    headers = previous;
    source.done();
    target.done();
  }
});
