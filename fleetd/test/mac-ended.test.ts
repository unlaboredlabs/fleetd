import { expect, spyOn, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hub } from "../src/hub/api/hub.ts";
import { link, NodeCommands } from "../src/hub/link/index.ts";
import { tellEnded } from "../src/hub/mac_tool/index.ts";
import { slots } from "../src/hub/slots/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { isoMs } from "../src/hub/store/time.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { ended, host } from "../src/node/mac_tool/index.ts";
import { ENDED_QUIET, Host, REFUSED_AGAIN, USED_GRACE } from "../src/node/mac_tool/host.ts";
import { foldersOf, inUse, leftBy, type Program, programs } from "../src/node/mac_tool/leftovers.ts";
import { errnoName } from "../src/node/util.ts";
import type { NodeAction } from "../src/shared/node_link.ts";
import { testNode } from "./node_helpers.ts";
import { addMachine, FakeLink, testHub } from "./screens_helpers.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";

const row = (pid: number, parent: number, at: Partial<Program>): Program =>
  ({ pid, parent, group: pid, started: "Mon Dec 14 23:40:56 2026", cwd: "/", file: "/usr/bin/tool", ...at });

test("a program is an ended agent's by the job that started it, once nothing else holds it", () => {
  const agent = "/w/T1";
  const all = [
    row(10, 1, { file: "/w/T1/cft/Chrome", agent }),
    row(11, 10, {}),
    row(12, 1, { cwd: "/w/T1/repo", agent }),
    row(13, 12, { cwd: "/w/T1/repo/mobile" }),
    // A daemon that left the folder, and a command whose environment the system hides, in a job's process group.
    row(14, 1, { agent }),
    row(15, 1, { cwd: "/w/T1/repo", group: 5 }),
    row(16, 1, { group: 5 }),
    row(17, 1, { cwd: realpathSync(tmpdir()), agent }),
    row(18, 6, { cwd: "/w/T1/repo", group: 6 }),
    // An editor a person opened on the folder and a server they left there, a job still running, a neighbour's, one in
    // two folders, one at work in a person's own folder, and the Simulator app.
    row(20, 2, { cwd: "/w/T1/repo" }),
    row(21, 1, { cwd: "/w/T1/repo", agent, group: 21 }),
    row(22, 21, { cwd: "/w/T1/repo", agent, group: 21 }),
    row(23, 1, { cwd: "/w/T12/repo", agent: "/w/T12" }),
    row(24, 1, { cwd: "/w/T1/repo", file: "/w/T2/tool", agent }),
    row(25, 1, {}),
    row(26, 1, { cwd: "/w/T1/repo" }),
    row(27, 1, { cwd: "/home/shop", agent }),
    row(28, 1, { file: "/Applications/Simulator.app/Simulator", agent, app: true }),
    // Started this second: a later sweep's.
    row(29, 1, { cwd: "/w/T1/repo", agent, fresh: true }),
  ];
  const { ours, unsure } = leftBy(all, "/w", "T1", new Set([21]), (p) => p.group === 5, new Set([6]));
  expect(ours.map((p) => p.pid).sort()).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18]);
  expect(unsure.map((p) => p.pid)).toEqual([20, 21, 22, 24, 26, 27, 28]);
  expect([...foldersOf(all, "/w")].sort()).toEqual(["T1", "T12", "T2"]);
});

test("a program is in use while something outside its own is connected to it, also once it stopped listening", () => {
  const used = (mine: Partial<Program>, other: Partial<Program> = {}) => {
    const program = row(10, 1, mine);
    return inUse([program, row(20, 1, other)], [program]).length > 0;
  };
  expect(used({ listens: [81], talks: ["81>500"] }, { talks: ["500>81"] })).toBe(true);
  expect(used({ talks: ["81>500"] }, { talks: ["500>81"] })).toBe(true);
  // A phone's, and one here whose program isn't listed.
  expect(used({ listens: [81], talks: ["81>500 away"] })).toBe(true);
  expect(used({ talks: ["81>500"] })).toBe(true);
  // Its own two ends, and connections to another's server, here or elsewhere.
  expect(used({ listens: [81], talks: ["81>500", "500>81"] })).toBe(false);
  expect(used({ talks: ["500>90"] }, { listens: [90], talks: ["90>500"] })).toBe(false);
  expect(used({ talks: ["500>90"] }, { listens: [90], fresh: true })).toBe(false);
  expect(used({ talks: ["500>443 away"] })).toBe(false);
});

/** Starts a program that detaches: a new session, its parent gone, as a server or a browser does; `agent`: from a job
 * of the agent with this folder. */
async function detach(cwd: string, argv: string[], agent?: string): Promise<number> {
  const child = Bun.spawn(["/bin/sh", "-c", 'setsid "$@" >/dev/null 2>&1 & echo $!', "sh", ...argv], { cwd, stdout: "pipe", env: { PATH: process.env.PATH, ...(agent ? { FLEETD_MAC_DIR: agent } : {}) } });
  const pid = Number(await new Response(child.stdout).text());
  await child.exited;
  return pid;
}

const caller = (taskId: string) => ({ machineId: "devbox", projectId: "p1", taskId, threadId: `t-${taskId}` });

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Lists the programs for real once all of `pids` show; what adopts orphans here may not be pid 1. */
async function listing(managed: ReturnType<typeof host>, pids: number[]): Promise<void> {
  const adopter = Number(readFileSync(`/proc/${pids[0]}/stat`, "utf8").split(") ").at(-1)!.split(" ")[1]);
  managed.programs = async () => (await programs()).map((p) => (p.parent === adopter ? { ...p, parent: 1 } : p));
  for (;;) {
    const seen = new Set((await programs()).filter((p) => p.cwd && !p.fresh).map((p) => p.pid));
    if (pids.every((pid) => seen.has(pid))) return;
    await Bun.sleep(100);
  }
}

test.skipIf(process.platform !== "linux")("what an ended agent's programs left behind ends with its folder, and what it can't tell is said once", async () => {
  const mac = testNode();
  const managed = host(mac.node);
  const dir = join(managed.root, "T1");
  const pids: number[] = [];
  const said: string[] = [];
  const info = spyOn(console, "info").mockImplementation((line: string) => void said.push(line));
  const temp = mkdtempSync(join(tmpdir(), "daemon-"));
  const held = () => Bun.spawn(["sleep", "300"], { cwd: join(dir, "repo") });
  let person: ReturnType<typeof held> | undefined;
  try {
    mkdirSync(join(dir, "repo/mobile"), { recursive: true });
    mkdirSync(join(managed.root, "T2"));
    // A shell goes by any name; `sleep` may be one program of many that looks at its own.
    copyFileSync("/bin/sh", join(dir, "browser"));
    const neighbour = join(managed.root, "T2");
    pids.push(
      await detach(join(dir, "repo/mobile"), ["sleep", "300"], dir),
      await detach("/", [join(dir, "browser"), "-c", "sleep 300; :"], dir),
      await detach("/", ["sleep", "300"], dir),
      await detach(temp, ["sleep", "300"], dir),
      await detach(neighbour, ["sleep", "300"], neighbour),
      // A person's, left in the folder by a shell that is gone.
      await detach(join(dir, "repo"), ["sleep", "300"]),
      // The task's own, at work in a person's folder.
      await detach(import.meta.dir, ["sleep", "300"], dir),
    );
    person = held();
    await listing(managed, [...pids, person.pid]);
    utimesSync(dir, 1, 1);
    expect(await managed.prepareEnded(["T1"])).toEqual(["T1"]);
    expect(pids.map(alive)).toEqual(pids.map(() => true));
    await managed.ended("T1");
    expect(pids.map(alive)).toEqual([false, false, false, false, true, true, true]);
    expect(alive(person.pid)).toBe(true);
    expect(existsSync(dir)).toBe(false);
    // Its folder is gone: what stayed isn't offered, looked at or logged again.
    expect(await managed.prepareEnded(["T1"], Date.now(), [], true)).toEqual([]);
    const about = said.filter((line) => line.includes("alone"));
    expect(about).toHaveLength(1);
    for (const pid of [person.pid, pids[5], pids[6]]) expect(about[0]).toContain(`${pid} `);
  } finally {
    info.mockRestore();
    person?.kill();
    rmSync(temp, { recursive: true });
    for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
    mac.done();
  }
}, 20_000);

test.skipIf(process.platform !== "linux")("an ended agent's server stays while a program of another agent is connected to it", async () => {
  const mac = testNode();
  const managed = host(mac.node);
  const [dir, other] = [join(managed.root, "T1"), join(managed.root, "T2")];
  const pids: number[] = [];
  try {
    for (const at of [dir, other]) mkdirSync(at, { recursive: true });
    const bun = (code: string) => [process.execPath, "-e", code];
    pids.push(await detach(dir, bun('const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); await Bun.write("port", String(s.port))'), dir));
    await until(() => existsSync(join(dir, "port")) && readFileSync(join(dir, "port"), "utf8") !== "");
    const port = readFileSync(join(dir, "port"), "utf8");
    pids.push(await detach(other, bun(`await Bun.connect({ hostname: "127.0.0.1", port: ${port}, socket: { data() {}, open() { void Bun.write("open", "") } } })`), other));
    await until(() => existsSync(join(other, "open")));
    await listing(managed, pids);
    const end = async () => {
      utimesSync(dir, 1, 1);
      expect(await managed.prepareEnded(["T1"])).toEqual(["T1"]);
      await managed.ended("T1");
      return [alive(pids[0]!), existsSync(dir)];
    };
    expect(await end()).toEqual([true, true]);
    process.kill(pids[1]!, "SIGKILL");
    await until(() => !alive(pids[1]!));
    expect(await end()).toEqual([false, false]);
  } finally {
    for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
    mac.done();
  }
}, 20_000);

for (const [how, server, full] of [["on one address", "127.0.0.1"], ["on two addresses of this computer", "127.0.0.2"], ["while the disk takes no file", "127.0.0.1", true]] as const) {
  test.skipIf(process.platform !== "linux")(`two ended agents' jobs connected to each other ${how} stay for an hour, the client also when it just started, then both end`, async () => {
    const mac = testNode();
    const managed = host(mac.node);
    const job = async (name: string, code: string) => {
      const agent = managed.agent(caller(name));
      await managed.step(agent, { step: "run", args: [`exec '${process.execPath}' -e '${code}'`], env: [], background: true });
    };
    const at = (name: string, file: string) => join(managed.root, name, file);
    const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
    try {
      // It stops listening once the other is connected.
      await job("T1", `const s = Bun.listen({ hostname: "${server}", port: 0, socket: { open(c) { s.stop(); c.write("ping"); }, data() {} } }); await Bun.write("pid", String(process.pid)); await Bun.write("port", String(s.port)); setInterval(() => {}, 1000)`);
      await until(() => read(at("T1", "port")) !== "");
      await listing(managed, [Number(read(at("T1", "pid")))]);
      await job("T2", `await Bun.connect({ hostname: "${server}", port: ${read(at("T1", "port"))}, socket: { data() { void Bun.write("pid", String(process.pid)); }, close() { void Bun.write("closed", "yes"); } } })`);
      await until(() => read(at("T2", "pid")) !== "");
      if (full) mkdirSync(join(managed.root, ".used-since"), { mode: 0o500 });
      const start = Date.now();
      const end = async (names: string[], after: number) => {
        for (const name of names) utimesSync(at(name, ".used"), 1, 1);
        expect(await managed.prepareEnded(names, start + after)).toEqual(names);
        for (const name of names) await managed.ended(name, start + after);
        return ["T1", "T2"].map((name) => managed.busyJobs().has(name));
      };
      expect(await end(["T1"], 0)).toEqual([true, true]);
      await listing(managed, [Number(read(at("T2", "pid")))]);
      expect(await end(["T1", "T2"], 1_000)).toEqual([true, true]);
      expect(await end(["T1", "T2"], USED_GRACE - 1)).toEqual([true, true]);
      expect(existsSync(at("T2", "closed"))).toBe(false);
      expect(await end(["T1", "T2"], USED_GRACE + 30_000)).toEqual([false, false]);
      expect(existsSync(at("T2", ""))).toBe(false);
    } finally {
      managed.stop();
      mac.done();
    }
  }, 30_000);
}

for (const how of ["counts on at the next node, also when the disk took no file before this one stopped", "starts again for what it runs once it is back at work"]) {
  test.skipIf(process.platform !== "linux")(`the hour of an ended agent's server in use ${how}`, async () => {
    const mac = testNode();
    let managed = host(mac.node);
    const [dir, other] = [join(managed.root, "T1"), join(managed.root, "T2")];
    const pids: number[] = [];
    const stopPair = () => {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch (e) {
          // Closing the server's socket can let the client exit before its turn.
          if (errnoName(e) !== "ESRCH") throw e;
        }
      }
    };
    try {
      const bun = (code: string) => [process.execPath, "-e", code];
      const pair = async () => {
        for (const at of [dir, other]) {
          rmSync(at, { recursive: true, force: true });
          mkdirSync(at, { recursive: true });
        }
        pids.push(await detach(dir, bun('const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); await Bun.write("port", String(s.port))'), dir));
        await until(() => existsSync(join(dir, "port")) && readFileSync(join(dir, "port"), "utf8") !== "");
        pids.push(await detach(other, bun(`await Bun.connect({ hostname: "127.0.0.1", port: ${readFileSync(join(dir, "port"), "utf8")}, socket: { data() {}, open() { void Bun.write("open", "") } } })`), other));
        await until(() => existsSync(join(other, "open")));
        await listing(managed, pids.slice(-2));
      };
      const start = Date.now();
      /** Whether the server runs after a sweep this long after the first. */
      const end = async (after: number) => {
        for (const at of [dir, join(dir, ".used")]) if (existsSync(at)) utimesSync(at, 1, 1);
        expect(await managed.prepareEnded(["T1"], start + after)).toEqual(["T1"]);
        await managed.ended("T1", start + after);
        return alive(pids.at(-2)!);
      };
      await pair();
      if (how.startsWith("counts")) {
        const marks = join(managed.root, ".used-since");
        mkdirSync(marks, { mode: 0o500 });
        expect(await end(0)).toBe(true);
        chmodSync(marks, 0o700);
        managed.stop();
        const next = new Host(managed.root, (managed as any).key);
        next.programs = managed.programs;
        managed = next;
        expect(await end(USED_GRACE - 1_000)).toBe(true);
        expect(await end(USED_GRACE + 30_000)).toBe(false);
      } else {
        expect(await end(0)).toBe(true);
        expect(alive(pids[1]!)).toBe(true);
        stopPair();
        await until(() => !pids.some(alive));
        pids.length = 0;
        await pair();
        managed.agent(caller("T1"));
        const again = USED_GRACE + 60_000;
        expect(await end(again)).toBe(true);
        expect(await end(again + USED_GRACE - 1_000)).toBe(true);
        expect(await end(again + USED_GRACE + 30_000)).toBe(false);
      }
    } finally {
      stopPair();
      managed.stop();
      mac.done();
    }
  }, 30_000);
}

test("a build of an ended agent whose folder is gone goes once other agents' jobs have ended", async () => {
  const mac = testNode();
  const managed = host(mac.node);
  managed.xcodeData = join(managed.root, "../xcode");
  const builds = ["Shop-T1-abc", "Shop-T2-abc"].map((name) => join(managed.xcodeData!, name));
  try {
    for (const build of builds) mkdirSync(build, { recursive: true });
    const other = managed.agent(caller("T3"));
    await managed.step(other, { step: "run", args: ["sleep 30"], env: [], background: true });
    await managed.prepareEnded(["T1"]);
    expect(builds.map((build) => existsSync(build))).toEqual([true, true]);
    await managed.step(other, { step: "kill", job: 1 });
    await until(() => managed.busyJobs().size === 0);
    await managed.prepareEnded(["T1", "T2"]);
    expect(builds.map((build) => existsSync(build))).toEqual([false, false]);
  } finally {
    managed.stop();
    mac.done();
  }
}, 20_000);

for (const how of ["recorded", "named after it", "recorded, and the folder's removal fails halfway"]) {
  test.skipIf(process.getuid?.() === 0)(`an ended agent's build outside its folder, ${how}, goes at a later sweep when another agent's job runs at the first`, async () => {
    const mac = testNode();
    const managed = host(mac.node);
    const [dir, xcode] = [join(managed.root, "T1"), join(managed.root, "../xcode")];
    const named = how === "named after it";
    const build = join(xcode, named ? "Shop-T1-abc" : "Shop-abc");
    const app = join(dir, "scratch/DevTools.app");
    try {
      managed.xcodeData = xcode;
      managed.cacheHome = join(managed.root, "../home");
      managed.listOpenFiles = async () => "p10\0n/usr/bin/tool\0";
      mkdirSync(build, { recursive: true });
      mkdirSync(join(dir, "repo"), { recursive: true });
      if (!named) writeFileSync(join(dir, ".derived-data"), `${build}\n`);
      if (how.includes("halfway")) {
        mkdirSync(app, { recursive: true });
        writeFileSync(join(app, "binary"), "tool");
        chmodSync(app, 0);
      }
      const other = managed.agent(caller("T2"));
      await managed.step(other, { step: "run", args: ["sleep 30"], env: [], background: true });
      const sweep = async (now = Date.now()) => {
        utimesSync(dir, 1, 1);
        for (const name of await managed.prepareEnded([], now, [], true)) if (name === "T1") await managed.ended(name, now);
        return [join(dir, "repo"), build, dir].map((path) => existsSync(path));
      };
      expect(await sweep()).toEqual([false, true, true]);
      if (existsSync(app)) chmodSync(app, 0o755);
      await managed.step(other, { step: "kill", job: 1 });
      await until(() => managed.busyJobs().size === 0);
      // A folder that was refused waits its day; its build doesn't.
      if (how.includes("halfway")) expect(await sweep()).toEqual([false, false, true]);
      expect(await sweep(Date.now() + (how.includes("halfway") ? REFUSED_AGAIN : 0))).toEqual([false, false, false]);
    } finally {
      if (existsSync(app)) chmodSync(app, 0o755);
      managed.stop();
      mac.done();
    }
  }, 20_000);
}

test.skipIf(process.platform !== "linux")("a sweep ends what older tasks left, folder gone or not, and keeps a running task's", async () => {
  const { hub, clock, link, done } = testHub();
  const mac = testNode();
  const pids: number[] = [];
  try {
    addMachine(hub, "devbox", { agentsMac: true });
    const managed = host(mac.node);
    const task = (title: string, days: number, state: "running" | "done" = "done") => {
      const at = isoMs(clock.ms - days * 86_400_000);
      const { taskId } = TaskRecords.create(hub.db.conn, {
        taskId: "", projectRef: { machineId: "devbox", projectId: "p1" }, workstreamId: "W1", kind: "write", state,
        title, prompt: "", attempt: 1, createdAt: at, endedAt: state === "done" ? at : undefined,
      });
      mkdirSync(join(managed.root, taskId, "repo"), { recursive: true });
      utimesSync(join(managed.root, taskId), 1, 1);
      return taskId;
    };
    const [browser, server, running, folder] = [task("browser", 15), task("server", 9), task("busy", 15, "running"), task("folder", 20)];
    // One of them works in the agent's folder itself.
    for (const [id, cwd] of [[browser, "repo"], [server, "."], [running, "repo"]] as const) pids.push(await detach(join(managed.root, id, cwd), ["sleep", "300"], join(managed.root, id)));
    await listing(managed, pids);
    rmSync(join(managed.root, browser), { recursive: true });
    rmSync(join(managed.root, server), { recursive: true });
    // What the folder alone knows of: a simulator it made, and a build outside it.
    managed.xcodeData = join(managed.root, "../xcode");
    const build = join(managed.xcodeData, "Shop-abc");
    mkdirSync(build, { recursive: true });
    writeFileSync(join(managed.root, folder, ".derived-data"), `${build}\n`);
    writeFileSync(join(managed.root, folder, ".sims"), "0A1B2C3D-0000-4000-8000-000000000001\n");
    utimesSync(join(managed.root, folder), 1, 1);
    const pruned: string[] = [];
    managed.pruneTaskSims = async (_, recorded) => (pruned.push(...recorded.map((s) => s.udid)), []);
    link.answer = async (_, frame) => ended(mac.node, frame as unknown as NodeAction);
    await tellEnded(hub);
    expect(pids.map(alive)).toEqual([false, false, true]);
    expect(existsSync(join(managed.root, folder))).toBe(false);
    expect(existsSync(build)).toBe(false);
    expect(pruned).toEqual(["0A1B2C3D-0000-4000-8000-000000000001"]);
    expect(existsSync(join(managed.root, running))).toBe(true);
  } finally {
    for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
    mac.done();
    done();
  }
}, 20_000);

test.skipIf(process.platform !== "darwin")("a folder macOS made with a rule against deleting it goes with its ended task's", async () => {
  const mac = testNode();
  const managed = host(mac.node);
  const dir = join(managed.root, "T1");
  const support = join(dir, "home/Library/Application Support");
  try {
    mkdirSync(support, { recursive: true });
    expect(Bun.spawnSync(["/bin/chmod", "+a", "group:everyone deny delete", support]).exitCode).toBe(0);
    utimesSync(dir, 1, 1);
    await managed.prepareEnded(["T1"]);
    await managed.ended("T1");
    expect(existsSync(dir)).toBe(false);
  } finally {
    Bun.spawnSync(["/bin/chmod", "-R", "-N", managed.root]);
    mac.done();
  }
});

test.skipIf(process.getuid?.() === 0)("an inaccessible app leaves the protected subtree but not its ended siblings, and is said once", async () => {
  const said: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation((line: string) => void said.push(line));
  const mac = testNode();
  const managed = host(mac.node);
  const owner = join(managed.root, "T1");
  const app = join(owner, "scratch", "DevTools.app");
  const build = join(owner, "DerivedData");
  try {
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, "binary"), "tool");
    chmodSync(app, 0);
    mkdirSync(build);
    writeFileSync(join(build, "build"), "ended");
    utimesSync(owner, 1, 1);
    const now = Date.now();
    for (const at of [now, now + 3_600_000]) {
      expect(await managed.prepareEnded(["T1"], at)).toEqual(["T1"]);
      await managed.ended("T1", at);
    }
    expect(existsSync(app)).toBe(true);
    expect(statSync(app).mode & 0o777).toBe(0);
    expect(existsSync(build)).toBe(false);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/ended task T1's folder.*; it tries again once a day: .*EACCES/);
  } finally {
    warn.mockRestore();
    if (existsSync(app)) chmodSync(app, 0o755);
    mac.done();
  }
});

test.skipIf(process.getuid?.() === 0)("an ended agent's folder macOS refuses to remove is said once, and tried again once a day, over a restart too", async () => {
  const mac = testNode();
  let managed = host(mac.node);
  const dir = join(managed.root, "T1");
  const app = join(dir, "scratch", "DevTools.app");
  const said: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation((line: string) => void said.push(line));
  mkdirSync(app, { recursive: true });
  // As on the Mac: the app's folder is read-only, and macOS won't have its mode changed.
  const handle = await open(app);
  const refuse = spyOn(Object.getPrototypeOf(handle), "chmod").mockImplementation(async () => {
    throw Object.assign(new Error("EPERM: operation not permitted, fchmod"), { code: "EPERM" });
  });
  await handle.close();
  try {
    writeFileSync(join(app, "binary"), "x".repeat(100_000));
    writeFileSync(join(dir, "scratch", "log"), "ended");
    mkdirSync(join(dir, "zz"));
    chmodSync(app, 0o555);
    utimesSync(dir, 1, 1);
    const start = Date.now();
    /** How often its removal was tried by a sweep this many hours after the first. */
    const sweep = async (hours: number) => {
      const [before, now] = [refuse.mock.calls.length, start + hours * 3_600_000];
      expect(await managed.prepareEnded(["T1"], now)).toEqual(["T1"]);
      await managed.ended("T1", now);
      return refuse.mock.calls.length - before;
    };
    expect(await sweep(0)).toBe(1);
    expect([existsSync(app), existsSync(join(dir, "scratch", "log")), existsSync(join(dir, "zz"))]).toEqual([true, false, false]);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/macOS refuses to let the Mac remove what is left of ended task T1's folder \(0\.0 GB\); it tries again once a day: .*EPERM/);
    expect(await sweep(1)).toBe(0);
    managed.stop();
    managed = new Host(managed.root, (managed as any).key);
    expect(await sweep(23)).toBe(0);
    expect(await sweep(25)).toBe(1);
    expect(await sweep(48)).toBe(0);
    expect(said).toHaveLength(1);
    refuse.mockRestore();
    await sweep(50);
    expect(existsSync(dir)).toBe(false);
  } finally {
    refuse.mockRestore();
    warn.mockRestore();
    if (existsSync(app)) chmodSync(app, 0o755);
    managed.stop();
    mac.done();
  }
});

test("only a confirmed ended folder can shed read-only DotSlash directories, without following links", async () => {
  const mac = testNode();
  const managed = host(mac.node);
  const owner = join(managed.root, "T1");
  const cache = join(owner, "scratch/home/Library/Caches/dotslash");
  const app = join(cache, "React Native DevTools.app");
  const live = join(managed.root, "T2");
  try {
    mkdirSync(app, { recursive: true });
    mkdirSync(live);
    writeFileSync(join(app, "binary"), "tool");
    writeFileSync(join(live, "build"), "live");
    symlinkSync(live, join(app, "link"));
    for (const dir of [app, cache, live]) chmodSync(dir, 0o555);
    utimesSync(owner, 1, 1);
    expect(await managed.prepareEnded(["T1"])).toEqual(["T1"]);
    expect(statSync(app).mode & 0o777).toBe(0o555);
    await managed.ended("T1");
    expect(existsSync(owner)).toBe(false);
    expect(statSync(live).mode & 0o777).toBe(0o555);
    expect(existsSync(join(live, "build"))).toBe(true);
  } finally {
    for (const dir of [cache, app, live]) if (existsSync(dir)) chmodSync(dir, 0o755);
    mac.done();
  }
});

test("the Mac keeps quiet folders through Monitor, CI, helper and lead waits, then cleans them when the waits are gone", async () => {
  const { hub, clock, link, done } = testHub();
  const mac = testNode();
  try {
    addMachine(hub, "devbox", { agentsMac: true });
    const root = host(mac.node).root;
    const createdAt = isoMs(clock.ms - 2 * ENDED_QUIET);
    const task = (threadId: string, state: "running" | "done" | "failed" | "cancelled" = "done") => {
      const { taskId } = TaskRecords.create(hub.db.conn, {
        taskId: "", projectRef: { machineId: "devbox", projectId: "p1" }, workstreamId: "W1", kind: "write", state,
        title: threadId, prompt: "", attempt: 1, createdAt, endedAt: createdAt, threadRef: { machineId: "runner", threadId },
      });
      const dir = join(root, taskId);
      mkdirSync(dir, { recursive: true });
      utimesSync(dir, 1, 1);
      return taskId;
    };
    const monitor = task("build");
    const ci = task("checks");
    const build = join(root, ci, "DerivedData");
    mkdirSync(build);
    writeFileSync(join(root, ci, ".used"), "");
    utimesSync(join(root, ci, ".used"), 1, 1);
    const managed = host(mac.node);
    managed.freeBytes = () => 22e9;
    managed.listOpenFiles = async () => `p10\0n${build}/app.o\0`;
    const asking = task("question");
    const waiting = task("helper");
    const helper = TaskRecords.create(hub.db.conn, {
      taskId: "", projectRef: { machineId: "devbox", projectId: "p1" }, workstreamId: "W1", kind: "read", state: "running",
      title: "helper", prompt: "", attempt: 1, createdAt, helperOf: waiting,
    });
    hub.db.conn.query("INSERT INTO task_questions (task_id, question_id, asked_ms, question) VALUES (?, 'q', ?, 'Which build?')").run(asking, clock.ms);
    const running = task("active", "running");
    const finished = [task("finished"), task("failed", "failed"), task("cancelled", "cancelled")];
    store(hub).threadUpsert({ thread: {
      machineId: "runner", projectId: "p1", threadId: "build", title: "Watching", status: "completed", headline: "", latestMessageTail: "",
      stale: false, asOf: createdAt, lastProgressAt: createdAt, watchingUntil: isoMs(clock.ms + 60_000),
    } });
    hub.db.conn.query("INSERT INTO ci_waits (task_id, url, created_ms) VALUES (?, ?, ?)").run(ci, "https://github.com/acme/app/pull/7", clock.ms);
    expect(TaskRecords.endedSince(hub.db.conn, createdAt.slice(0, 10), isoMs(clock.ms), ci, "runner")).toEqual([]);
    link.answer = async (_, frame) => ended(mac.node, frame as unknown as NodeAction);
    const kept = (taskId: string) => existsSync(join(root, taskId));
    await tellEnded(hub);
    expect(existsSync(build)).toBe(true);
    managed.listOpenFiles = async () => "p10\0n/usr/bin/tool\0";
    await tellEnded(hub);
    const active = [monitor, ci, asking, waiting, running];
    expect(active.filter(kept)).toEqual(active);
    expect(existsSync(build)).toBe(false);
    expect(finished.filter(kept)).toEqual([]);
    clock.ms += 60_001;
    hub.db.conn.query("DELETE FROM ci_waits WHERE task_id = ?").run(ci);
    hub.db.conn.query("DELETE FROM task_questions WHERE task_id = ?").run(asking);
    TaskRecords.put(hub.db.conn, { task: { ...helper, state: "done", endedAt: isoMs(clock.ms) } });
    await tellEnded(hub);
    expect(active.filter(kept)).toEqual([running]);
  } finally {
    mac.done();
    done();
  }
});

test("the hub rechecks each folder after simulator pruning and earlier removals, even before the next mac command", async () => {
  const { hub, clock, link, done } = testHub();
  const mac = testNode();
  try {
    addMachine(hub, "devbox", { agentsMac: true });
    const nodeHost = host(mac.node);
    const createdAt = isoMs(clock.ms - 2 * ENDED_QUIET);
    const writer = (title: string) => {
      const task = TaskRecords.create(hub.db.conn, {
        taskId: "", projectRef: { machineId: "devbox", projectId: "p1" }, workstreamId: "W1", kind: "write", state: "done",
        title, prompt: "", attempt: 1, createdAt, endedAt: createdAt,
      });
      const dir = join(nodeHost.root, task.taskId);
      mkdirSync(dir, { recursive: true });
      utimesSync(dir, 1, 1);
      return task;
    };
    const first = writer("first");
    const resumed = writer("resumed");
    const last = writer("last");
    nodeHost.pruneTaskSims = async () => {
      TaskRecords.put(hub.db.conn, { task: { ...resumed, state: "running", endedAt: undefined } });
      return [];
    };
    link.answer = async (_, frame) => {
      const result = await ended(mac.node, frame as unknown as NodeAction);
      if (!existsSync(join(nodeHost.root, first.taskId))) TaskRecords.put(hub.db.conn, { task: { ...last, state: "running", endedAt: undefined } });
      return result;
    };
    await tellEnded(hub);
    expect(existsSync(join(nodeHost.root, first.taskId))).toBe(false);
    expect(existsSync(join(nodeHost.root, resumed.taskId))).toBe(true);
    expect(existsSync(join(nodeHost.root, last.taskId))).toBe(true);
  } finally {
    mac.done();
    done();
  }
});

test("a writer's start and the Mac's final folder confirmation cannot be in flight together", async () => {
  const { hub, clock, t: service, ports, lead, w: order } = tasksKit();
  const mac = testNode();
  const link = hub.area("link", () => new FakeLink());
  const sending = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  try {
    addMachine(hub, "devbox", { agentsMac: true });
    const createdAt = isoMs(clock.ms - 2 * ENDED_QUIET);
    const writer = (threadId: string) => {
      const { taskId } = TaskRecords.create(hub.db.conn, {
        taskId: "", projectRef: P, workstreamId: order.workstreamId, kind: "write", state: "done", title: threadId,
        prompt: "", attempt: 1, createdAt, endedAt: createdAt, threadRef: { machineId: P.machineId, threadId },
      });
      const dir = join(host(mac.node).root, taskId);
      mkdirSync(dir, { recursive: true });
      utimesSync(dir, 1, 1);
      return { taskId, dir };
    };
    const starting = writer("starting");
    const removing = writer("removing");
    const send = ports.send;
    ports.send = async (thread, message, id) => {
      if (thread.threadId === "starting") {
        sending.resolve();
        await resume.promise;
      }
      return send(thread, message, id);
    };
    const start = service.message(lead, starting.taskId, "continue");
    await sending.promise;
    let during: string | undefined;
    link.answer = async (_, frame) => {
      const action = frame as unknown as NodeAction;
      if (action.confirmed && action.tasks?.includes(removing.taskId)) {
        during = (await service.message(lead, removing.taskId, "verify the build")).state;
      }
      return ended(mac.node, action);
    };
    await tellEnded(hub);
    resume.resolve();
    await start;
    expect(during).toBe("queued");
    expect(existsSync(starting.dir)).toBe(true);
    expect(existsSync(removing.dir)).toBe(false);
    await until(() => service.get(removing.taskId)?.state === "running");
    expect(ports.sends.some((sent) => sent.message === "verify the build")).toBe(true);
  } finally {
    resume.resolve();
    mac.done();
    hub.shutdown.abort();
    hub.db.close();
  }
});

for (const delivery of ["during disconnect", "after reconnect", "before hub restart"]) {
  test(`a Mac confirmation delivered ${delivery} cannot delete a running writer's folder`, async () => {
    const { hub, clock, t: service, lead, w: order, ports } = tasksKit();
    const mac = testNode();
    let active = hub;
    let removal: ReturnType<typeof ended> | undefined;
    try {
      addMachine(hub, "devbox", { agentsMac: true });
      const createdAt = isoMs(clock.ms - 2 * ENDED_QUIET);
      const { taskId } = TaskRecords.create(hub.db.conn, {
        taskId: "", projectRef: P, workstreamId: order.workstreamId, kind: "write", state: "done", title: "test",
        prompt: "", attempt: 1, createdAt, endedAt: createdAt, threadRef: { machineId: P.machineId, threadId: "build" },
      });
      const dir = join(host(mac.node).root, taskId);
      mkdirSync(dir, { recursive: true });
      if (delivery === "before hub restart") {
        for (let index = 0; index < 500; index++) mkdirSync(join(dir, String(index)));
      }
      utimesSync(dir, 1, 1);
      const commands = new NodeCommands();
      link(hub).request = commands.request.bind(commands);
      let buffered: NodeAction | undefined;
      const deliver = (action: NodeAction) => {
        void ended(mac.node, action).then((reply) => commands.resolve("devbox", { t: "node_action_result", ...reply }));
        return true;
      };
      const detach = commands.attach("devbox", 1, (frame) => {
        const action = frame as unknown as NodeAction;
        if (!action.confirmed) return deliver(action);
        buffered = action;
        if (delivery === "before hub restart") removal = ended(mac.node, action);
        queueMicrotask(detach);
        return true;
      });
      await tellEnded(hub);
      expect(buffered).toBeDefined();
      expect((await service.message(lead, taskId, "verify the build")).state).toBe("queued");
      if (delivery === "during disconnect") removal = ended(mac.node, buffered!);
      let current = service;
      if (delivery === "before hub restart") {
        hub.shutdown.abort();
        active = new Hub(hub.config, hub.db, clock);
        slots(active).observeMachine(P.machineId, P.machineId, { cpus: 16, load1: 0.5, memTotalBytes: 32 * 1024 ** 3 });
        current = active.area("tasks", () => new Tasks(active, ports));
        current.retrySoon();
        await new Promise((resolve) => setImmediate(resolve));
        expect(current.get(taskId)?.state).toBe("queued");
        link(active).request = commands.request.bind(commands);
      }
      commands.attach("devbox", 2, (frame) => deliver(frame as unknown as NodeAction));
      await tellEnded(active);
      await until(() => current.get(taskId)?.state === "running");
      expect(active.db.conn.query("SELECT task_id FROM mac_removals").all()).toEqual([]);
      if (removal) await removal;
      else await ended(mac.node, buffered!);
      expect(existsSync(dir)).toBe(delivery === "after reconnect");
    } finally {
      await removal;
      mac.done();
      active.shutdown.abort();
      hub.db.close();
    }
  });
}
