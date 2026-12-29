// A PR's build for a person's screen, read as the team's GitHub App reads it: a stand-in for GitHub's API on loopback
// (the PR, its head's runs, their artifacts, and the artifact's download, redirected to where its zip is), the zip
// made here, and the project's repos as the projects area keeps them.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { FILE_MAX } from "fleetd/hub/machine_roles/device_steps";
import { fetchSeam } from "../../src/artifacts/fetch.ts";
import { githubBuilds, RATIO, ZIP_MAX } from "../../src/browser/builds.ts";
import { Github } from "../../src/github/index.ts";
import type { Instance } from "../../src/instance.ts";
import { project, type TestDb, team, startOne, stopCluster } from "../harness.ts";

let db: TestDb;
let one: Instance;
let a: string;
const r = { machineId: "m1", projectId: "p1" };
const SHA = "abcdef1234567890";

/** What the stand-in serves: the head's runs, each run's artifacts, and each artifact's zip. */
let runs: { id: number; status: string }[] = [];
let artifacts: Record<number, { id: number; name: string; expired?: boolean; size_in_bytes?: number }[]> = {};
let zips: Record<number, Uint8Array> = {};
const asked: string[] = [];
let server: ReturnType<typeof Bun.serve>;

/** A zip of `entries`, each stored as it is, or deflated. */
function zipOf(entries: { name: string; data: Uint8Array; deflate?: boolean }[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let at = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const body = e.deflate ? Buffer.from(Bun.deflateSync(e.data as Uint8Array<ArrayBuffer>)) : Buffer.from(e.data);
    const crc = Bun.hash.crc32(e.data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(e.deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(e.deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(at, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    at += 30 + name.length + body.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(at, 16);
  return new Uint8Array(Buffer.concat([...locals, dir, end]));
}

beforeAll(async () => {
  ({ db, one } = await startOne());
  a = await team(db, "a");
  await project(db, a, r.machineId, r.projectId);
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key, base)
      values ('m1', 'p1', 'app', 'm1', 'p1', 'github.com/acme/app', 'main')`;
  });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      asked.push(url.pathname);
      let m: RegExpMatchArray | null;
      if (url.pathname === "/repos/acme/app/pulls/7") return Response.json({ head: { sha: SHA } });
      if (url.pathname === "/repos/acme/app/actions/runs") return Response.json({ workflow_runs: url.searchParams.get("head_sha") === SHA ? runs : [] });
      if ((m = url.pathname.match(/^\/repos\/acme\/app\/actions\/runs\/(\d+)\/artifacts$/))) return Response.json({ artifacts: artifacts[Number(m[1])] ?? [] });
      // GitHub answers a download with where the zip is; the zip itself needs no key.
      if ((m = url.pathname.match(/^\/repos\/acme\/app\/actions\/artifacts\/(\d+)\/zip$/))) return new Response(null, { status: 302, headers: { location: `${url.origin}/blob/${m[1]}` } });
      if ((m = url.pathname.match(/^\/blob\/(\d+)$/))) return new Response(zips[Number(m[1])] ?? new Uint8Array());
      return new Response("{}", { status: 404 });
    },
  });
  fetchSeam(one.service).allow = (address) => address === "127.0.0.1";
});
afterAll(async () => {
  server.stop(true);
  await stopCluster(db, one);
});

const reach = async () => ({ github: new Github({ api: `http://127.0.0.1:${server.port}`, web: "" }, { clock: { now: () => Date.now() } }), auth: { bearer: "test" } });
const builds = () => githubBuilds(one.service, reach);
const pr = { repo: "acme/app", number: 7 };

test("a PR of a repo that isn't the project's is refused before GitHub is asked", async () => {
  asked.length = 0;
  await expect(builds().find(a, r, { repo: "acme/other", number: 7 }, "android")).rejects.toMatchObject({ code: "invalid", message: "acme/other isn't a repository of this bot." });
  expect(asked).toEqual([]);
});

test("a build too large is refused before it is downloaded, and one that inflates past RATIO isn't installed", async () => {
  asked.length = 0;
  await expect(builds().fetch(a, r, pr, "android", { runId: 14, artifact: "apk", sha: SHA })).rejects.toThrow("is gone from its CI run");
  artifacts = { 14: [{ id: 7, name: "apk", size_in_bytes: ZIP_MAX + 1 }] };
  await expect(builds().fetch(a, r, pr, "android", { runId: 14, artifact: "apk", sha: SHA })).rejects.toThrow(`more than the ${FILE_MAX >> 20} MiB`);
  expect(asked.some((p) => p.startsWith("/blob/"))).toBe(false);
  // A megabyte of zeros deflates to almost nothing: far past RATIO times its zip.
  artifacts = { 14: [{ id: 8, name: "apk", size_in_bytes: 2_000 }] };
  zips = { 8: zipOf([{ name: "app.apk", data: new Uint8Array(1 << 20), deflate: true }]) };
  expect((1 << 20) / (zips[8]?.length ?? 1)).toBeGreaterThan(RATIO);
  await expect(builds().fetch(a, r, pr, "android", { runId: 14, artifact: "apk", sha: SHA })).rejects.toThrow("can't be read");
  // An artifact with no .apk in it.
  artifacts = { 14: [{ id: 9, name: "apk", size_in_bytes: 100 }] };
  zips = { 9: zipOf([{ name: "readme.md", data: new TextEncoder().encode("no build") }]) };
  await expect(builds().fetch(a, r, pr, "android", { runId: 14, artifact: "apk", sha: SHA })).rejects.toThrow("holds no .apk file");
});
