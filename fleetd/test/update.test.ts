// Ports the core of crates/fleetd/src/update/tests.rs: the checked download from a local fake release (never the real
// release server), the swap, and the watcher with fake ports.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finish, type Plan, type Ports, readVerdict, run } from "../src/update/finish.ts";
import {
  restore,
  sha256Hex,
  swap,
} from "../src/update/index.ts";
import { servicesIn } from "../src/update/service.ts";
import { tempHome } from "./helpers.ts";

const build = new TextEncoder().encode("#!/bin/sh\necho new build\n".repeat(2000));
const next = new TextEncoder().encode("#!/bin/sh\necho the next build\n");
let cutOnce = true;
let downloads = 0;

/** A release server written by hand over TCP, so a body can be cut off for real (Bun.serve would fix its length). */
function answer(path: string, range: string | undefined): { head: string; body: Uint8Array; cut?: number } {
  const text = (status: string, body: string, type = "text/plain") => ({ head: `HTTP/1.1 ${status}\r\ncontent-type: ${type}\r\n`, body: new TextEncoder().encode(body) });
  // A release from before pins: its release.json names no checksums, its SHA256SUMS does.
  if (path === "/rel/release.json") return text("200 OK", JSON.stringify({ cliVersion: "1.0.0" }));
  if (path === "/rel/SHA256SUMS") return text("200 OK", `${sha256Hex(build)}  fleetd-linux-x64\n${"0".repeat(64)} *fleetd-bad\n`);
  // One whose names edge republished after its release.json was read: the plain name and SHA256SUMS are the next build's.
  if (path === "/pinned/release.json") return text("200 OK", JSON.stringify({ cliVersion: "1.0.0", sha256: { "fleetd-linux-x64": sha256Hex(build) } }));
  if (path === "/pinned/SHA256SUMS") return text("200 OK", `${sha256Hex(next)}  fleetd-linux-x64\n`);
  if (path === "/pinned/fleetd-linux-x64") return { head: "HTTP/1.1 200 OK\r\n", body: next };
  if (path === `/pinned/fleetd-linux-x64-${sha256Hex(build).slice(0, 16)}`) return { head: "HTTP/1.1 200 OK\r\n", body: build };
  if (path === "/rel/fleetd-bad") return text("200 OK", "not it");
  if (path === "/down/release.json") return text("503 Service Unavailable", "boom");
  if (path === "/rel/fleetd-linux-x64") {
    downloads++;
    const from = range ? Number(/bytes=(\d+)-/.exec(range)?.[1]) : 0;
    const rest = build.slice(from);
    if (cutOnce && from === 0) {
      // Part of the build, then the connection ends: the download asks again from the byte it stopped at.
      cutOnce = false;
      return { head: "HTTP/1.1 200 OK\r\n", body: rest, cut: 20000 };
    }
    if (from > 0) return { head: `HTTP/1.1 206 Partial Content\r\ncontent-range: bytes ${from}-${build.length - 1}/${build.length}\r\n`, body: rest };
    return { head: "HTTP/1.1 200 OK\r\n", body: rest };
  }
  return text("404 Not Found", "no");
}

const release = Bun.listen<{ buf: string }>({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    open(s) {
      s.data = { buf: "" };
    },
    data(s, chunk) {
      s.data.buf += new TextDecoder().decode(chunk);
      const end = s.data.buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      const [line, ...headers] = s.data.buf.slice(0, end).split("\r\n");
      const path = line!.split(" ")[1]!;
      const range = headers.find((h) => h.toLowerCase().startsWith("range:"))?.slice(6).trim();
      const a = answer(path, range);
      s.write(`${a.head}content-length: ${a.body.length}\r\nconnection: close\r\n\r\n`);
      s.write(a.cut !== undefined ? a.body.slice(0, a.cut) : a.body);
      s.end();
    },
  },
});
const home = tempHome();
afterAll(() => {
  release.stop(true);
  home.done();
});

test("the swap keeps the previous binary, and a restore puts it back", () => {
  const exe = join(home.dir, "fleetd");
  writeFileSync(exe, "old");
  const next = join(home.dir, "next");
  writeFileSync(next, "new");
  const prev = join(home.dir, "update", "fleetd.prev");
  swap(exe, next, new TextEncoder().encode("old"), prev);
  expect([readFileSync(exe, "utf8"), readFileSync(prev, "utf8")]).toEqual(["new", "old"]);
  restore(exe, prev);
  expect(readFileSync(exe, "utf8")).toBe("old");
  const units = join(home.dir, "units");
  require("node:fs").mkdirSync(units);
  writeFileSync(join(units, "fleetd-node.service"), `ExecStart=${exe} node run`);
  writeFileSync(join(units, "fleetd-hub.service"), `ExecStart=${exe} hub start`);
  writeFileSync(join(units, "fleetd-hub-lab.service"), "ExecStart=/other/fleetd hub start");
  expect(servicesIn(units, exe)).toEqual([
    { name: "fleetd-hub.service", unit: "hub" },
    { name: "fleetd-node.service", unit: "node" },
  ]);
});

/** A service manager and a clock that move on as the watcher looks. */
function fakePorts(upOn: string | undefined, refuse = false) {
  let now = 0;
  const restarts: string[] = [];
  const ports: Ports = {
    restart(s) {
      if (refuse) throw new Error(`restarting ${s.name} exited with exit status: 1`);
      restarts.push(s.name);
    },
    healthy: async (_h, version) => version === upOn,
    ran: () => undefined,
    sleep: async (ms) => {
      now += ms;
    },
    nowMs: () => now,
  };
  return { ports, restarts };
}

function plan(dir: string): Plan {
  const exe = join(dir, "fleetd");
  const prev = join(dir, "fleetd.prev");
  writeFileSync(exe, "new");
  writeFileSync(prev, "old");
  return {
    exe,
    prev,
    service: { name: "fleetd-hub.service", unit: "hub" },
    from: "1.0.0",
    to: "1.1.0",
    health: { kind: "hub", url: "http://127.0.0.1:1" },
    waitSecs: 90,
    verdict: join(dir, "verdict.json"),
  };
}

test("the watcher keeps a build that comes up, puts back one that doesn't, and one the manager refused", async () => {
  const p = plan(home.dir);
  expect(await finish(p, fakePorts("1.1.0").ports)).toEqual({ state: "done", stage: null, message: "runs 1.1.0" });
  const back = fakePorts("1.0.0");
  expect(await finish(p, back.ports)).toEqual({
    state: "rolled_back",
    stage: "health",
    message: "1.1.0 didn't come up healthy within 90 s, so 1.0.0 was put back and runs again",
  });
  expect(back.restarts.length).toBe(2);
  expect(readFileSync(p.exe, "utf8")).toBe("old");
  writeFileSync(p.exe, "new");
  expect(await finish(p, fakePorts(undefined, true).ports)).toEqual({
    state: "failed",
    stage: "restart",
    message: "restarting fleetd-hub.service exited with exit status: 1, so it never restarted onto 1.1.0 and still runs 1.0.0; its previous binary was put back",
  });
  // `fleetd update-finish <plan>`: its verdict lands where the hub reads it.
  const planPath = join(home.dir, "plan.json");
  writeFileSync(planPath, JSON.stringify(p));
  const write = process.stdout.write;
  process.stdout.write = () => true;
  const code = await run(planPath, fakePorts("1.1.0").ports);
  process.stdout.write = write;
  expect(code).toBe(0);
  expect(readVerdict(p.verdict)).toEqual({ state: "done", stage: null, message: "runs 1.1.0" });
  const err = process.stderr.write;
  process.stderr.write = () => true;
  expect(await run(join(home.dir, "nothing.json"))).toBe(2);
  process.stderr.write = err;
});

/**
 * A new build that gets `share` of a core, comes up healthy once it used `upAfterCpuMs` of CPU (never when undefined),
 * and runs as `pids(nowMs, restarts)` (a new pid at each restart by default); the build put back gets `backShare` of
 * a core (`share` by default) and comes up once it used `backAfterCpuMs` (at once by default).
 */
function busyPorts(o: {
  share: number;
  upAfterCpuMs?: number;
  backShare?: number;
  backAfterCpuMs?: number;
  pids?: (now: number, restarts: number) => number | null;
}) {
  let now = 0;
  let restartedAt = 0;
  let restarts = 0;
  const cpu = () => (now - restartedAt) * (restarts > 1 ? (o.backShare ?? o.share) : o.share);
  const ports: Ports = {
    restart() {
      restarts++;
      restartedAt = now;
    },
    healthy: async (_h, version) =>
      version === "1.1.0" ? o.upAfterCpuMs !== undefined && cpu() >= o.upAfterCpuMs : restarts > 1 && cpu() >= (o.backAfterCpuMs ?? 0),
    ran: () => {
      const pid = o.pids ? o.pids(now, restarts) : 100 + restarts;
      return pid === null ? "down" : { pid, cpuMs: cpu() };
    },
    sleep: async (ms) => {
      now += ms;
    },
    nowMs: () => now,
  };
  return { ports, now: () => now };
}

test("the watcher keeps a build a busy machine starves, counting the CPU time it got, not the clock", async () => {
  const dir = join(home.dir, "busy");
  mkdirSync(dir);
  const p = plan(dir);
  // The devbox at load 60, Nov 26: a quarter of a core, so the 30 s of CPU its start takes are 2 min on the clock.
  const busy = busyPorts({ share: 0.25, upAfterCpuMs: 30_000 });
  expect(await finish(p, busy.ports)).toEqual({ state: "done", stage: null, message: "runs 1.1.0" });
  expect(busy.now()).toBeGreaterThan(90_000);
  expect(readFileSync(p.exe, "utf8")).toBe("new");
});

test("the watcher puts back a build that spins, one that exits, and one stuck idle", async () => {
  const dir = join(home.dir, "bad");
  mkdirSync(dir);
  // Never up on a whole core: 90 s of CPU time.
  const spins = busyPorts({ share: 1 });
  expect(await finish(plan(dir), spins.ports)).toEqual({
    state: "rolled_back",
    stage: "health",
    message: "1.1.0 didn't come up healthy in 90 s of CPU time, so 1.0.0 was put back and runs again",
  });
  expect(spins.now()).toBe(90_000);
  // It exits 3 s in, and the service manager starts it again 5 s later: put back at once, not after 90 s.
  const exits = busyPorts({ share: 0.5, pids: (now, restarts) => (restarts === 0 ? 6 : now < 3000 ? 7 : now < 8000 ? null : 8) });
  expect((await finish(plan(dir), exits.ports)).message).toBe("1.1.0 stopped before it came up healthy, so 1.0.0 was put back and runs again");
  expect(exits.now()).toBeLessThan(5000);
  // Alive, not up and using no CPU: the clock's cap, three times the wait.
  const idle = busyPorts({ share: 0 });
  expect((await finish(plan(dir), idle.ports)).message).toBe("1.1.0 didn't come up healthy within 270 s, so 1.0.0 was put back and runs again");
  expect(idle.now()).toBe(270_000);
  expect(readFileSync(join(dir, "fleetd"), "utf8")).toBe("old");
});
