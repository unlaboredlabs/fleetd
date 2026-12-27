import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as files from "node:fs/promises";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hubCall } from "../src/node/browser/node.ts";
import { installWrapper, iosEnv, writeConfig } from "../src/node/device/ios/wrapper.ts";
import { startupCleanups } from "../src/node/index.ts";
import { serveLeadSocket } from "../src/node/lead/index.ts";
import { MacClient, place } from "../src/node/mac_tool/client.ts";
import { Host } from "../src/node/mac_tool/host.ts";
import { start as startMac } from "../src/node/mac_tool/index.ts";
import { forwarderDir, installForwarder, launchEnv } from "../src/node/mac_tool/shim.ts";
import { sealStep } from "../src/node/mac_tool/protocol.ts";
import { NodeBoxKey } from "../src/node/identity.ts";
import { Storage } from "../src/node/storage.ts";
import { publicKeyOf } from "../src/shared/sealed_box.ts";
import { tempHome } from "./helpers.ts";
import { ledgerOn } from "./node/ledger.ts";
import { testNode } from "./node_helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

/** An agent's node, a stand-in for the agents' Mac in a temp folder, and the hub's two calls between them. `own`: the
 * agent's machine is the Mac itself, as the hub's `mac_where` names a Mac that runs agents to its own agents; `sims`,
 * the `mac_call`'s simulators at once. */
function setup({ own = false, sims }: { own?: boolean; sims?: number | null } = {}) {
  const macHome = tempHome();
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const host = new Host(join(macHome.dir, "mac"), new NodeBoxKey(secret));
  // The stand-in Mac's disk has room, whatever this machine's has: temp files may be in a memory smaller than the floor.
  host.freeBytes = () => 100e9;
  if (own) host.own = "devbox";
  const agent = testNode("devbox");
  const caller = { machineId: "devbox", projectId: "p1", taskId: "T7", threadId: "t1" };
  const sent: Record<string, unknown>[] = [];
  agent.link.answer = async (op, args) => {
    if (op === "mac_send") sent.push(args);
    if (op === "mac_where") {
      const key = Buffer.from(publicKeyOf(secret)).toString("base64");
      return own ? { machineId: "devbox", boxPubKey: key, name: "Ada's MacBook", here: true } : { machineId: "mac1", boxPubKey: key, name: "Mac mini" };
    }
    if (op === "mac_send") {
      const answer = await host.answer({ id: "c1", caller, sealed: String(args.sealed), ...(sims === undefined ? {} : { sims }) });
      if (answer.error) throw Object.assign(new Error(answer.error.message), { toJSON: () => answer.error });
      return { sealed: answer.sealed! };
    }
    return {};
  };
  // The agent's worktree: a git checkout with a file and an ignored one.
  const work = tempHome();
  const wt = join(own ? macHome.dir : work.dir, "repo");
  mkdirSync(wt);
  Bun.spawnSync(["git", "init", "-q", wt]);
  writeFileSync(join(wt, "app.txt"), "v1\n");
  writeFileSync(join(wt, ".gitignore"), "build/\n");
  cleanups.push(macHome.done, agent.done, work.done, () => (host.endJobs(), host.stop()));
  const side = { home: agent.node.home, call: (op: string, args: Record<string, unknown>, opts: { threadId: string; cwd: string; waitMs: number }) => hubCall(agent.node, op, args, opts) };
  return { host, client: new MacClient(side, () => ["/pinned/fleetd-bun-1"]), wt, macRoot: join(macHome.dir, "mac"), secret, caller, sent, agentHome: agent.node.home, link: agent.link };
}

test("after a node restart agent-device still reaches the session's Mac simulator or asks for mac sim start", async () => {
  const { host, client, wt, agentHome, link } = setup();
  host.freeBytes = () => 100e9;
  const sim = join(host.root, "sim");
  installWrapper(sim);
  writeFileSync(join(sim, "node"), '#!/bin/sh\necho "$2 $(cat "$AGENT_DEVICE_CONFIG")"\n', { mode: 0o755 });
  host.sims = {
    touch() {},
    ran() {},
    start: async () => {
      writeConfig(sim, "mac-T7", "U1");
      return { step: "sim_start", udid: "U1", device: "iPhone" };
    },
    env: (name: string, path: string) => iosEnv(sim, `mac-${name}`, `${sim}:${path}`),
  } as unknown as Host["sims"];
  writeFileSync(join(agentHome, "agent-device"), '#!/bin/sh\necho local-android\n', { mode: 0o755 });
  const env = Object.fromEntries(launchEnv(agentHome, "t1", `${agentHome}:/usr/bin:/bin`));
  expect(await client.call("t1", wt, { step: "sim_start" })).toMatchObject({ udid: "U1" });

  startupCleanups(agentHome);
  const next = testNode("devbox", { runner: true }, agentHome);
  next.link.answer = link.answer;
  next.node.area("mac_tool.self", () => [process.execPath, join(import.meta.dir, "../src/main.ts")]);
  startMac(next.node);
  // The forwarder the node before wrote names a pin that is gone; this start points it at `mac`, off its event loop.
  while (readFileSync(join(forwarderDir(agentHome, "t1"), "agent-device"), "utf8").includes("/pinned/")) await Bun.sleep(1);
  const socket = join(agentHome, "node.sock");
  cleanups.push(await serveLeadSocket(socket, {
    relay: next.node.area("link").relay,
    identify: () => ({ kind: "session", session: "t1" }),
    maskFor: () => { throw new Error("unexpected relay"); },
    mac: (thread, frame) => next.node.area("local").answer(thread, frame),
  }));
  const snapshot = async () => {
    const p = Bun.spawn(["/bin/sh", "-c", "agent-device snapshot"], {
      cwd: wt, env: { ...env, FLEETD_NODE_SOCK: socket, FLEETD_THREAD_ID: "t1" }, stdout: "pipe", stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([p.exited, p.stdout.text(), p.stderr.text()]);
    return { code, text: (out + err).trim() };
  };
  expect(await snapshot()).toEqual({ code: 0, text: 'snapshot {"platform":"ios","udid":"U1"}' });
  host.sims = undefined;
  const gone = await snapshot();
  expect(gone.code).not.toBe(0);
  expect(gone.text).toContain("mac sim start");
  expect(gone.text).not.toContain("local-android");
  next.node.area("launch").ended("t1");
  expect(existsSync(forwarderDir(agentHome, "t1"))).toBe(false);
}, 30_000);

test("an interrupted Mac launch cannot permanently pin an ended checkout", async () => {
  const { host, wt, macRoot } = setup({ own: true });
  const db = new Database(":memory:");
  const first = new Storage(dirname(wt), ledgerOn(db));
  const log = join(macRoot, "T7", "jobs", "1.log");
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, "");
  first.claim(wt, "worktree", "session:ended");
  first.leaseCheckout(wt, `mac:${log}`);
  await first.close();
  const next = new Storage(dirname(wt), ledgerOn(db));
  try {
    host.adoptJobs();
    expect(next.sessions()).toEqual(["ended"]);
  } finally {
    await next.close();
    db.close();
  }
});

test("a Mac job runs in a home of the agent's own, never the Mac's person's", async () => {
  const { client, wt, macRoot } = setup();
  await client.call("t1", wt, { step: "push" });
  const run = (await client.call("t1", wt, {
    step: "run",
    args: ['echo "home=$HOME foundation=$CFFIXED_USER_HOME" && mkdir -p ~/.ledgerapp && echo "a dev run" > ~/.ledgerapp/ledger.db'],
  })) as { job: number };
  let out = "";
  let offset = 0;
  for (let i = 0; i < 20; i++) {
    const logs = (await client.call("t1", wt, { step: "logs", job: run.job, offset })) as { dataB64: string; offset: number; done: boolean };
    out += Buffer.from(logs.dataB64, "base64").toString();
    offset = logs.offset;
    if (logs.done) break;
  }
  const home = join(macRoot, "T7", "home");
  expect(home).not.toBe(process.env.HOME);
  expect(out).toBe(`home=${home} foundation=${home}\n`);
  // What a program keeps under ~ lands in the agent's folder, which goes with it.
  expect(readFileSync(join(home, ".ledgerapp", "ledger.db"), "utf8")).toBe("a dev run\n");
}, 30_000);

test("a Mac push stops with git's error if a file vanishes on all five tries", async () => {
  const { client, wt } = setup();
  writeFileSync(join(wt, "z1"), "building\n");
  writeFileSync(join(wt, ".git/info/attributes"), "app.txt filter=build\n");
  const clean = "echo try >> .git/tries; if [ -e z1 ]; then mv z1 z2; else mv z2 z1; fi; cat";
  expect(Bun.spawnSync(["git", "-C", wt, "config", "filter.build.clean", clean]).exitCode).toBe(0);
  const push = () => client.call("t1", wt, { step: "push" });
  await expect(push()).rejects.toThrow("unable to stat 'z1': No such file or directory");
  expect(readFileSync(join(wt, ".git/tries"), "utf8")).toBe("try\n".repeat(5));
  expect(existsSync(join(wt, ".git/index"))).toBe(false);
  expect(Bun.spawnSync(["git", "-C", wt, "config", "--unset", "filter.build.clean"]).exitCode).toBe(0);
  const { folder } = await push() as { folder: string };
  expect(readFileSync(join(folder, "app.txt"), "utf8")).toBe("v1\n");
});

test("a Mac pull across volumes stages the file beside its destination and replaces it atomically", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  const part = join(home.dir, "pull.part");
  const checkout = join(home.dir, "checkout");
  const dest = join(checkout, "screen.png");
  mkdirSync(checkout);
  writeFileSync(part, "new");
  writeFileSync(dest, "old");
  const rename = files.rename;
  const move = spyOn(files, "rename").mockImplementation(async (from, to) => {
    if (from === part) throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
    expect(String(from).startsWith(`${checkout}/`)).toBe(true);
    expect(readFileSync(dest, "utf8")).toBe("old");
    await rename(from, to);
  });
  try {
    await place(part, dest, false);
    expect(move).toHaveBeenCalledTimes(2);
    expect(readFileSync(dest, "utf8")).toBe("new");
    expect(readdirSync(checkout)).toEqual(["screen.png"]);
  } finally {
    move.mockRestore();
  }
});

test("the Mac takes a step once, only for the session the hub names, sealed to its own key", async () => {
  const { host, secret, caller } = setup();
  const envelope = { thread: "t1", atMs: Date.now(), nonce: "n1", answerKey: Buffer.alloc(32, 1).toString("base64"), step: { step: "ps" as const } };
  const sealed = sealStep(publicKeyOf(secret), envelope);
  expect((await host.answer({ id: "1", caller, sealed })).sealed).toBeDefined();
  expect((await host.answer({ id: "2", caller, sealed })).error?.message).toBe("the step came a second time");
  const other = sealStep(publicKeyOf(secret), { ...envelope, nonce: "n2" });
  expect((await host.answer({ id: "3", caller: { ...caller, threadId: "t2" }, sealed: other })).error?.message).toBe(
    "the step was sealed for another agent's session",
  );
  const stale = sealStep(publicKeyOf(secret), { ...envelope, nonce: "n3", atMs: Date.now() - 10 * 60_000 });
  expect((await host.answer({ id: "4", caller, sealed: stale })).error?.message).toContain("more than 5 minutes");
  const wrong = sealStep(publicKeyOf(crypto.getRandomValues(new Uint8Array(32))), { ...envelope, nonce: "n4" });
  expect((await host.answer({ id: "5", caller, sealed: wrong })).error?.message).toBe("the step was not sealed to this Mac's key");
  expect(existsSync(join(host.root, "T7", "bin", "xcodebuild"))).toBe(true);
});

test("sim_end and phone_end are never blocked below the disk floor, and sim_end removes the forwarder even when the Mac is unreachable", async () => {
  const { host, client, wt, agentHome } = setup();
  const { ToolError } = await import("../src/shared/errors.ts");
  // Simulate a Mac below the 20 GB floor (14 GB free).
  host.freeBytes = () => 14e9;
  await expect(client.call("t1", wt, { step: "run", args: ["echo hi"] })).rejects.toThrow("14.0 GB free");
  await expect(client.call("t1", wt, { step: "sim_start" })).rejects.toThrow("14.0 GB free");

  // sim_end and phone_end still succeed below the floor and clear the agent-device forwarder.
  await installForwarder(agentHome, "t1", ["/pinned/fleetd-bun-1"]);
  const forwarderPath = join(forwarderDir(agentHome, "t1"), "agent-device");
  expect(existsSync(forwarderPath)).toBe(true);
  expect(await client.call("t1", wt, { step: "sim_end" })).toMatchObject({ step: "sim_end", ended: false });
  expect(existsSync(forwarderPath)).toBe(false);
  expect(await client.call("t1", wt, { step: "phone_end" })).toMatchObject({ step: "phone_end", ended: false });

  // Even when the Mac is offline (mac_where fails), sim_end still removes the forwarder before throwing.
  await installForwarder(agentHome, "t1", ["/pinned/fleetd-bun-1"]);
  const offline = new MacClient(
    {
      home: agentHome,
      call: async () => {
        throw new ToolError("machine_offline", "No agents' Mac is online");
      },
    },
    () => ["/pinned/fleetd-bun-1"],
  );
  await expect(offline.call("t1", wt, { step: "sim_end" })).rejects.toThrow("No agents' Mac is online");
  expect(existsSync(forwarderPath)).toBe(false);
});
