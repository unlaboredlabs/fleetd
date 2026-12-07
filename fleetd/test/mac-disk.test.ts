// The agents' Mac keeps room (W827, Nov 22: 1.1 GB left and every iOS build failing; W890, Nov 26: 127 MB left and
// every `mac run` dying on its own log): ended tasks' folders go when the hub says so, what they left running ends,
// builds land in the agent's own DerivedData, caches and idle folders go while the disk is short, a step that writes
// makes room first and is refused plainly under the floor, job logs are capped, and the doctor warns.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENDED_QUIET, Host, sweep } from "../src/node/mac_tool/host.ts";
import { NodeBoxKey } from "../src/node/identity.ts";
import { tempHome } from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

const DAY = 86_400_000;

/** A Mac's `~/work` in a temp folder, with a host over it. */
function mac() {
  const home = tempHome();
  const host = new Host(join(home.dir, "work"), new NodeBoxKey(crypto.getRandomValues(new Uint8Array(32))));
  cleanups.push(home.done, () => (host.endJobs(), host.stop()));
  return { host, root: host.root, home: home.dir };
}

/** An agent's folder as a step leaves it, with a build in its DerivedData, last used `usedMs` ago. */
function folder(root: string, name: string, usedMs = 0, now = Date.now()): string {
  const dir = join(root, name);
  mkdirSync(join(dir, "DerivedData", "Build"), { recursive: true });
  writeFileSync(join(dir, "DerivedData", "Build", "app.o"), "x");
  writeFileSync(join(dir, ".used"), "");
  const at = (now - usedMs) / 1000;
  utimesSync(join(dir, ".used"), at, at);
  return dir;
}

const caller = (task: string) => ({ machineId: "devbox", projectId: "p1", taskId: task, threadId: `t-${task}` });

test("the hub's word that tasks ended removes their folders, ending their jobs and simulators, never one outside ~/work", async () => {
  const { host, root } = mac();
  const now = Date.now();
  // T2 left a background job running and T3 a simulator; T4 was used a minute ago (its task may have gone on).
  const ended: string[] = [];
  host.sims = {
    activity: () => [{ agent: "T3", projectId: "p1", device: "iPhone 17", sinceMs: 1 }],
    touch: () => {},
    ran: () => {},
    env: () => undefined,
    end: (agent: string) => ended.push(agent) > 0,
  } as never;
  const [started] = (await host.step(host.agent(caller("T2")), { step: "run", args: ["sleep 30"], env: [], background: true })) as [{ job: number }, Uint8Array];
  expect(started.job).toBe(1);
  for (const t of ["T1", "T2", "T3"]) folder(root, t, 2 * ENDED_QUIET, now);
  folder(root, "T4", 60_000, now);
  // The agents' shared cache, which the job made.
  expect(existsSync(join(root, ".cache"))).toBe(true);
  expect(await host.ended(["T1", "T2", "T3", "T4", "T9", "../x", ".cache"], now)).toEqual(["T1", "T2", "T3"]);
  expect(readdirSync(root).sort()).toEqual([".cache", "T4"]);
  // Its job was signalled (fleetd's own process group), and its simulator given back.
  expect(host.activity().jobs).toEqual([]);
  expect(ended).toEqual(["T1", "T2", "T3"]);
  // T4's goes at the hub's next word, once nothing used it for ENDED_QUIET.
  expect(await host.ended(["T4"], now + ENDED_QUIET)).toEqual(["T4"]);
});

test("at the node's start the job logs an older node left without their records go; the agents' work stays", () => {
  const { host, root } = mac();
  const dir = folder(root, "T1");
  mkdirSync(join(dir, "jobs"));
  writeFileSync(join(dir, "jobs", "1.log"), "x".repeat(1000));
  mkdirSync(join(dir, "repo"));
  host.adoptJobs();
  expect(readdirSync(join(dir, "jobs"))).toEqual([]);
  expect(existsSync(join(dir, "repo"))).toBe(true);
  expect(host.activity().jobs).toEqual([]);
});

test("the sweep keeps a folder nothing touched for FOLDER_DAYS while its agent still runs a job there", async () => {
  const { root } = mac();
  const now = Date.now();
  folder(root, "T1", 4 * DAY, now);
  folder(root, "T2", 4 * DAY, now);
  folder(root, "T3", 0, now);
  expect(await sweep(root, 3, now, new Set(["T2"]))).toEqual(["T1"]);
  expect(readdirSync(root).sort()).toEqual(["T2", "T3"]);
});

test("an older node's folder without .used goes by its own time, a node's start keeps that time, and a folder that isn't fleetd's never goes", async () => {
  const { root } = mac();
  const now = Date.now();
  const old = (name: string) => {
    mkdirSync(join(root, name, "repo"), { recursive: true });
    const at = (now - 10 * DAY) / 1000;
    utimesSync(join(root, name), at, at);
  };
  old("T2970");
  old("my-project");
  // A node's start drops an older node's job logs and leaves the folder's time as it was (it made the folder new for ever before).
  mkdirSync(join(root, "T2970", "jobs"));
  writeFileSync(join(root, "T2970", "jobs", "1.log"), "x");
  utimesSync(join(root, "T2970"), (now - 10 * DAY) / 1000, (now - 10 * DAY) / 1000);
  new Host(root, new NodeBoxKey(crypto.getRandomValues(new Uint8Array(32)))).adoptJobs();
  expect(readdirSync(join(root, "T2970", "jobs"))).toEqual([]);
  expect(await sweep(root, 3, now)).toEqual(["T2970"]);
  expect(readdirSync(root)).toEqual(["my-project"]);
});
