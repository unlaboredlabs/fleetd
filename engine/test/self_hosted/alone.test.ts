// The engine alone on its own Postgres (`Options.alone`, over src/self_hosted/database.ts), each a real process on one
// folder: it stops and starts without waiting for anyone, ends or takes up what was under way, and is one at a time.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { NAME_HELD_MS } from "../../src/instance.ts";
import { testEnv } from "../env.ts";
import { asTeam, BASE_DOMAIN, key, team, type TestDb, waitUntil } from "../harness.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "alone-")));
type Said = { url: string; port: number; engineMs: number; stopMs: number; refused: string };

/** An engine on the folder: what it said once it serves (or was refused), and the owner's connection to its database. */
async function engine() {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "alone.ts"), dir], { env: testEnv("runner"), stdout: "pipe", stderr: "pipe" });
  const said = {} as Said;
  let log = "";
  void (async () => {
    for await (const chunk of child.stderr) log += Buffer.from(chunk).toString();
  })();
  const read = (async () => {
    let text = "";
    for await (const chunk of child.stdout) {
      text += Buffer.from(chunk).toString();
      for (const line of text.split("\n").slice(0, -1)) if (line.startsWith("{")) Object.assign(said, JSON.parse(line));
      text = text.slice(text.lastIndexOf("\n") + 1);
    }
  })();
  await waitUntil(() => said.port !== undefined || said.refused !== undefined || child.exitCode !== null, "the engine", { tries: 600, intervalMs: 50 });
  if (said.port === undefined && said.refused === undefined) throw new Error(`the engine ended: ${log}`);
  const sql = said.url === undefined ? undefined : new SQL({ url: said.url, max: 2 });
  const end = async (signal: "SIGTERM" | "SIGKILL") => {
    await sql?.close();
    child.kill(signal);
    await Promise.all([child.exited, read]);
    return said;
  };
  return { said, admin: sql as SQL, end };
}
type Engine = Awaited<ReturnType<typeof engine>>;

let one: Engine;
let a: string;
let secret: string;
beforeAll(async () => {
  one = await engine();
  a = await team(one as unknown as TestDb, "a");
  secret = await key(one as unknown as TestDb, a, "test", { role: "read" });
  await one.admin.unsafe(`create table counted (n int); insert into counted values (0); create table outside_runs (n int generated always as identity, ended boolean not null default false);
    grant all on counted, outside_runs to fleetd_service`);
}, 60_000);
afterAll(async () => {
  await one?.end("SIGTERM");
  rmSync(dir, { recursive: true, force: true });
});

const headers = () => ({ Host: `a.${BASE_DOMAIN}`, Authorization: `Bearer ${secret}` });
const queue = (kind: string, ms: number) => asTeam(one as unknown as TestDb, a, (tx) => tx`insert into jobs (kind, data) values (${kind}, ${{ ms }}::jsonb)`);
const jobs = () => one.admin<{ kind: string; attempts: number; error: string | null }[]>`select kind, attempts, error_kind as error from jobs where kind like 'slow.%' order by kind`;
const counted = async () => (await one.admin<{ n: number }[]>`select n from counted`)[0]?.n;
const outsideRuns = async () => (await one.admin<{ ended: boolean }[]>`select ended from outside_runs order by n`).map((run) => run.ended);
/** Both jobs in the middle of their work, `ms` long: the outside one first, as the other holds the team's turn until it ends. */
async function bothUnderWay(ms: number): Promise<void> {
  await queue("slow.outside", ms);
  await queue("slow.count", ms);
  const look = async () => (await outsideRuns()).at(-1) === false && (await one.admin`select 1 from pg_stat_activity where wait_event = 'PgSleep'`).length === 1;
  await waitUntil(look, "both jobs under way", { tries: 200, intervalMs: 50 });
}

test("idle, with 300 sockets open, it stops at once, and a second one on its folder is refused while it runs", async () => {
  const second = await engine();
  expect((await second.end("SIGKILL")).refused).toBe(`fleetd already runs on ${dir}. Stop that one first, or start this one on another folder.`);

  const sockets = Array.from({ length: 300 }, () => new WebSocket(`ws://127.0.0.1:${one.said.port}/slow/socket`, { headers: headers() } as never));
  await Promise.all(sockets.map((ws) => new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = () => reject(new Error("no socket")))))));
  const closed = Promise.all(sockets.map((ws) => new Promise<number>((resolve) => (ws.onclose = (event) => resolve(event.code)))));
  // 5 ms apart, as among several, they alone would take 1.5 s.
  expect((await one.end("SIGTERM")).stopMs).toBeLessThan(1_000);
  expect(new Set(await closed)).toEqual(new Set([1001]));
  one = await engine();
}, 60_000);

test("its stop lets the jobs and the call under way end", async () => {
  await bothUnderWay(1_500);
  const call = fetch(`http://127.0.0.1:${one.said.port}/slow?ms=1500`, { method: "POST", headers: headers() });
  await Bun.sleep(100);
  await one.end("SIGTERM");
  expect(await (await call).text()).toBe("done");
  one = await engine();
  expect([await jobs(), await counted(), await outsideRuns()]).toEqual([[], 1, [true]]);
}, 60_000);

test("killed in the middle of its jobs, it starts again at once, and each runs once more, one at a time", async () => {
  await bothUnderWay(60_000);
  // Waits behind the first in the team's turn, and counts on what that one leaves.
  await queue("slow.count", 0);
  await one.end("SIGKILL");

  one = await engine();
  expect(one.said.engineMs).toBeLessThan(NAME_HELD_MS);
  expect(await one.admin`select name from instances`).toHaveLength(1);
  // The one that waited runs, and those cut short are failed tries, without waiting for any claim to run out.
  const cut = [{ kind: "slow.count", attempts: 1, error: "died" }, { kind: "slow.outside", attempts: 1, error: "died" }];
  await waitUntil(jobs, "the jobs cut short", { tries: 200, intervalMs: 50, ok: (seen) => Bun.deepEquals([...seen].map((job) => ({ ...job })), cut) });
  expect([await counted(), await outsideRuns()]).toEqual([2, [true, false]]);
  // Their backoff is over.
  await one.admin`update jobs set data = '{"ms": 300}', leased_until = now() where kind like 'slow.%'`;
  await waitUntil(jobs, "their second try", { tries: 300, intervalMs: 50, ok: (seen) => seen.length === 0 });
  expect([await counted(), await outsideRuns()]).toEqual([3, [true, false, true]]);
}, 60_000);
