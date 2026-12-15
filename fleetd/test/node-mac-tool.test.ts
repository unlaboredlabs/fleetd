import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hubCall } from "../src/node/browser/node.ts";
import { MacClient, place } from "../src/node/mac_tool/client.ts";
import { Host } from "../src/node/mac_tool/host.ts";
import { sealStep } from "../src/node/mac_tool/protocol.ts";
import { NodeBoxKey } from "../src/node/identity.ts";
import { Storage } from "../src/node/storage.ts";
import { publicKeyOf } from "../src/shared/sealed_box.ts";
import { tempHome } from "./helpers.ts";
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
  return { host, client: new MacClient(side, () => ["/pinned/fleetd-bun-1"]), wt, macRoot: join(macHome.dir, "mac"), secret, caller, sent, agentHome: agent.node.home };
}

test("push, run, logs and pull: the agent's worktree on the Mac, its job's output, and its files back", async () => {
  const { client, wt, macRoot } = setup();
  const pushed = (await client.call("t1", wt, { step: "push" })) as { folder: string; sentBytes: number };
  expect(pushed.folder).toBe(join(macRoot, "T7", "repo"));
  expect(pushed.sentBytes).toBeGreaterThan(0);
  expect(readFileSync(join(pushed.folder, "app.txt"), "utf8")).toBe("v1\n");
  // A second push of the same tree sends nothing; a change sends only what's new.
  expect(((await client.call("t1", wt, { step: "push" })) as { sentBytes: number }).sentBytes).toBe(0);
  writeFileSync(join(wt, "app.txt"), "v2\n");
  await client.call("t1", wt, { step: "push" });
  expect(readFileSync(join(pushed.folder, "app.txt"), "utf8")).toBe("v2\n");

  const run = (await client.call("t1", wt, {
    step: "run",
    args: ["mkdir -p build/out && echo built > build/out/a.txt && cat app.txt && echo token=$TOKEN"],
    env: [{ name: "TOKEN", value: "s3cr3t-value" }],
  })) as { job: number };
  let out = "";
  let offset = 0;
  for (let i = 0; i < 20; i++) {
    const logs = (await client.call("t1", wt, { step: "logs", job: run.job, offset })) as { dataB64: string; offset: number; done: boolean; exitCode?: number };
    out += Buffer.from(logs.dataB64, "base64").toString();
    offset = logs.offset;
    if (logs.done) {
      expect(logs.exitCode).toBe(0);
      break;
    }
  }
  // The values it was given are masked in its log.
  expect(out).toBe("v2\ntoken=***TOKEN***\n");
  const ps = (await client.call("t1", wt, { step: "ps" })) as { jobs: { job: number; running: boolean; exitCode?: number }[] };
  expect(ps.jobs).toEqual([expect.objectContaining({ job: run.job, running: false, exitCode: 0 })]);

  const file = await client.call("t1", wt, { step: "pull", path: "build/out/a.txt", to: "from-mac.txt" });
  expect(file).toEqual({ step: "pull", path: join(wt, "from-mac.txt"), bytes: 6, mac: { name: "Mac mini" } });
  expect(readFileSync(join(wt, "from-mac.txt"), "utf8")).toBe("built\n");
  await client.call("t1", wt, { step: "pull", path: "build" });
  expect(readFileSync(join(wt, "build", "out", "a.txt"), "utf8")).toBe("built\n");
  // Never outside the agent's folder on the Mac, or outside the worktree here.
  // A file that is there, on any OS: this worktree's own, outside the agent's folder on the Mac.
  await expect(client.call("t1", wt, { step: "pull", path: join(wt, "app.txt") })).rejects.toThrow("outside your folder on the Mac");
  await expect(client.call("t1", wt, { step: "pull", path: "app.txt", to: "../x" })).rejects.toThrow("outside your worktree");
}, 30_000);

test("an interrupted Mac launch cannot permanently pin an ended checkout", async () => {
  const { host, wt, macRoot } = setup({ own: true });
  const db = new Database(":memory:");
  const first = new Storage(dirname(wt), db);
  const log = join(macRoot, "T7", "jobs", "1.log");
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, "");
  first.claim(wt, "worktree", "session:ended");
  first.leaseCheckout(wt, `mac:${log}`);
  await first.close();
  const next = new Storage(dirname(wt), db);
  try {
    host.adoptJobs();
    expect(next.sessions()).toEqual(["ended"]);
  } finally {
    await next.close();
    db.close();
  }
});

test.each([true, false])("a background Mac job holds its checkout across adoption (job record: %s)", async (saved) => {
  const { client, wt, macRoot, secret } = setup({ own: true });
  const db = new Database(":memory:");
  const storage = new Storage(dirname(wt), db);
  const owner = "session:worker";
  storage.claim(wt, "worktree", owner);
  const fifo = join(wt, "gate");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  const gate = fs.openSync(fifo, "r+");
  const adopted = new Host(macRoot, new NodeBoxKey(secret));
  adopted.own = "devbox";
  try {
    const run = await client.call("t1", wt, { step: "run", args: ["read line < gate"], background: true }) as { job: number };
    expect(storage.held(owner)).toBe(true);
    if (saved) {
      storage.release(`mac:${join(macRoot, "T7", "jobs", `${run.job}.log`)}`);
      expect(storage.held(owner)).toBe(false);
    } else fs.unlinkSync(join(macRoot, "T7", "jobs", `${run.job}.json`));
    adopted.adoptJobs();
    expect(storage.held(owner)).toBe(true);
    expect(adopted.busyJobs().has("T7")).toBe(true);
    fs.writeSync(gate, "done\n");
    const logs = await client.call("t1", wt, { step: "logs", job: run.job, offset: 0 });
    expect(logs).toMatchObject({ done: true, exitCode: 0 });
    expect(storage.held(owner)).toBe(false);
  } finally {
    adopted.stop();
    fs.closeSync(gate);
    await storage.close();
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

test("a Mac pull across volumes stages the file beside its destination and replaces it atomically", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  const part = join(home.dir, "pull.part");
  const checkout = join(home.dir, "checkout");
  const dest = join(checkout, "screen.png");
  mkdirSync(checkout);
  writeFileSync(part, "new");
  writeFileSync(dest, "old");
  const rename = fs.renameSync;
  const move = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (from === part) throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
    expect(String(from).startsWith(`${checkout}/`)).toBe(true);
    expect(readFileSync(dest, "utf8")).toBe("old");
    rename(from, to);
  });
  try {
    await place(part, dest, false);
    expect(move).toHaveBeenCalledTimes(2);
    expect(readFileSync(dest, "utf8")).toBe("new");
    expect(fs.readdirSync(checkout)).toEqual(["screen.png"]);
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

test("a step's absent fields may come as null, as the Rust client sends them", async () => {
  const { host, client, wt } = setup();
  await client.call("t1", wt, { step: "push" });
  const agent = host.agent({ machineId: "devbox", projectId: "p1", taskId: "T7", threadId: "t1" });
  const snapshot = Bun.spawnSync(["git", "-C", join(host.root, "T7", "repo"), "rev-parse", "HEAD"]).stdout.toString().trim();
  // A checkout sent again with `"pack": null`: what the Mac holds already.
  const [done] = await host.step(agent, { step: "checkout", snapshot, pack: null } as never);
  expect(done).toEqual({ step: "checkout", folder: join(host.root, "T7", "repo") });
  const { destination } = await import("../src/node/mac_tool/client.ts");
  mkdirSync(join(wt, "out"));
  expect(destination(wt, "build/a.txt", null)).toBe(join(wt, "a.txt"));
}, 30_000);

test("sim_end and phone_end are never blocked below the disk floor, and sim_end removes the forwarder even when the Mac is unreachable", async () => {
  const { host, client, wt, agentHome } = setup();
  const { forwarderDir, installForwarder } = await import("../src/node/mac_tool/shim.ts");
  const { ToolError } = await import("../src/shared/errors.ts");
  // Simulate a Mac below the 20 GB floor (14 GB free).
  host.freeBytes = () => 14e9;
  await expect(client.call("t1", wt, { step: "run", args: ["echo hi"] })).rejects.toThrow("14.0 GB free");
  await expect(client.call("t1", wt, { step: "sim_start" })).rejects.toThrow("14.0 GB free");

  // sim_end and phone_end still succeed below the floor and clear the agent-device forwarder.
  installForwarder(agentHome, "t1", ["/pinned/fleetd-bun-1"]);
  const forwarderPath = join(forwarderDir(agentHome, "t1"), "agent-device");
  expect(existsSync(forwarderPath)).toBe(true);
  expect(await client.call("t1", wt, { step: "sim_end" })).toMatchObject({ step: "sim_end", ended: false });
  expect(existsSync(forwarderPath)).toBe(false);
  expect(await client.call("t1", wt, { step: "phone_end" })).toMatchObject({ step: "phone_end", ended: false });

  // Even when the Mac is offline (mac_where fails), sim_end still removes the forwarder before throwing.
  installForwarder(agentHome, "t1", ["/pinned/fleetd-bun-1"]);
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

test("fleetd mac agent-device exits non-zero on error frames including low-disk refusals", async () => {
  const { answer, UNAVAILABLE } = await import("../src/cli/mac_tool.ts");
  expect(answer({ error: { code: "failed", message: "The agents' Mac has 14.0 GB free" } })).toEqual({
    text: "mac: The agents' Mac has 14.0 GB free\n",
    code: 1,
  });
  expect(answer({ result: { step: "run" }, error: { code: "failed", message: "boom" } })).toEqual({
    text: "mac: boom\n",
    code: 1,
  });
  expect(answer({ error: { code: "machine_offline", message: "offline" } })).toEqual({
    text: "mac: offline\n",
    code: UNAVAILABLE,
    lost: true,
  });

  // End-to-end CLI check: fleetd mac agent-device against a mock node.sock returning a low-disk refusal exits 1.
  const { createServer } = await import("node:net");
  const dir = tempHome();
  cleanups.push(dir.done);
  const sock = join(dir.dir, "node.sock");
  const server = createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString();
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl)) as { id: string };
      conn.end(
        `${JSON.stringify({
          t: "lead_result",
          id: req.id,
          error: { code: "failed", message: "The agents' Mac has 14.0 GB free on its disk, under the 20.0 GB a job, push or simulator needs." },
        })}\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  cleanups.push(() => server.close());
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts"), "mac", "agent-device", "screenshot"], {
    env: { ...process.env, FLEETD_NODE_SOCK: sock, FLEETD_MAC_HOME: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  expect(code).toBe(1);
  expect(stderr).toContain("mac: The agents' Mac has 14.0 GB free");
});
