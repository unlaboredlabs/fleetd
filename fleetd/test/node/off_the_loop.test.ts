// The node answers on one thread, and a call that waits for the disk on it holds up every agent of the machine for as
// long as the disk is busy. What moves many bytes or looks into every session's folder does it elsewhere: here each
// such piece of work runs with the synchronous file calls watched, and none may come from its source file.
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { keep, kept } from "../../src/node/actions/mcp.ts";
import { clearLocalAssignments, controlPath, sessionDir } from "../../src/node/device/agent_device.ts";
import { MacClient, worktreeOf } from "../../src/node/mac_tool/client.ts";
import { Host } from "../../src/node/mac_tool/host.ts";
import { forwarderDir, installForwarder, installShim, refreshForwarders } from "../../src/node/mac_tool/shim.ts";
import { NodeBoxKey } from "../../src/node/identity.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { Storage } from "../../src/node/storage.ts";
import { publicKeyOf } from "../../src/shared/sealed_box.ts";
import { checkedTo, isBuild, sha256Hex } from "../../src/update/index.ts";
import { tempHome } from "../helpers.ts";
import { ledgerOn } from "./ledger.ts";
import { gitRepo, hubCalls, sessionConfig, syncedFirst, until } from "./session-kit.ts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

const WAITS = ["openSync", "readSync", "writeSync", "fsyncSync", "copyFileSync", "writeFileSync", "readFileSync", "readdirSync", "renameSync", "rmSync", "mkdirSync", "mkdtempSync"] as const;

/** Runs `work`; the synchronous file calls and spawns made meanwhile from one of `sources` (any of ours if none is
 * named), but for those of the stand-in Mac, which would be another machine's. */
async function onTheLoop(sources: string[] | undefined, work: () => Promise<unknown>): Promise<string[]> {
  const made: string[] = [];
  const watch = (owner: Record<string, unknown>, name: string) => {
    const real = owner[name] as (...args: unknown[]) => unknown;
    return spyOn(owner as Record<string, () => unknown>, name).mockImplementation(((...args: unknown[]) => {
      const stack = new Error().stack ?? "";
      const from = stack.match(/\/src\/([\w/]+\.ts)/)?.[1] ?? "";
      if ((sources ? sources.includes(from) : from) && !stack.includes("mac_tool/host.ts")) made.push(`${name} in ${from}`);
      return real(...args);
    }) as () => unknown);
  };
  const spies = [...WAITS.map((n) => watch(fs as unknown as Record<string, unknown>, n)), watch(Bun as unknown as Record<string, unknown>, "spawnSync")];
  try {
    await work();
  } finally {
    for (const s of spies) s.mockRestore();
  }
  return made;
}

test("a node's start looks into every session's folder off its event loop", async () => {
  const { dir: home, done } = tempHome();
  cleanups.push(done);
  for (let i = 0; i < 40; i++) mkdirSync(join(home, "sessions", `s${i}`), { recursive: true });
  for (const s of ["s3", "s39"]) {
    mkdirSync(sessionDir(home, s), { recursive: true });
    writeFileSync(join(sessionDir(home, s), "config.json"), "{}");
    writeFileSync(controlPath(home, s), "human\n");
    await installForwarder(home, s, ["/pinned/gone"]);
  }
  const made = await onTheLoop(["node/device/agent_device.ts", "node/mac_tool/shim.ts", "node/secrets/files.ts", "node/util.ts"], async () => {
    await clearLocalAssignments(home);
    await installShim(home, ["/pinned/now"]);
    await refreshForwarders(home);
  });
  expect(made).toEqual([]);
  const mac = join(home, "mac", "bin", "mac");
  expect(readFileSync(mac, "utf8")).toContain("exec '/pinned/now' mac ");
  for (const s of ["s3", "s39"]) {
    expect(existsSync(join(sessionDir(home, s), "config.json"))).toBe(false);
    expect(existsSync(controlPath(home, s))).toBe(false);
    expect(readFileSync(join(forwarderDir(home, s), "agent-device"), "utf8")).toContain(`exec '${mac}' agent-device `);
  }
  expect(existsSync(forwarderDir(home, "s4"))).toBe(false);
});

test("a push to the agents' Mac and a pull from it move their files off the node's event loop", async () => {
  const { dir, done } = tempHome();
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const host = new Host(join(dir, "mac"), new NodeBoxKey(secret));
  host.freeBytes = () => 100e9;
  // As on a node: what a step leaves in its scratch folder goes by the storage, which moves it aside first.
  mkdirSync(join(dir, "node"));
  const db = new Database(":memory:");
  const storage = new Storage(join(dir, "node"), ledgerOn(db));
  cleanups.push(done, () => (host.endJobs(), host.stop()));
  const caller = { machineId: "devbox", projectId: "p1", taskId: "T7", threadId: "t1" };
  const client = new MacClient({
    home: join(dir, "node"),
    call: async (op, args) =>
      op === "mac_where"
        ? { machineId: "mac1", boxPubKey: Buffer.from(publicKeyOf(secret)).toString("base64") }
        : { sealed: (await host.answer({ id: "c1", caller, sealed: String(args.sealed) })).sealed! },
  });
  const wt = join(dir, "repo");
  mkdirSync(join(wt, "src"), { recursive: true });
  Bun.spawnSync(["git", "init", "-q", wt]);
  writeFileSync(join(wt, "src", "app.txt"), "v1\n");
  const made = await onTheLoop(["node/mac_tool/client.ts", "node/secrets/files.ts"], async () => {
    expect(await worktreeOf(join(wt, "src"), undefined)).toBe(fs.realpathSync(wt));
    await client.call("t1", wt, { step: "push" });
    await client.call("t1", wt, { step: "pull", path: "src/app.txt", to: "back.txt" });
    await client.call("t1", wt, { step: "pull", path: "src", to: "folder" });
  });
  await storage.close();
  db.close();
  expect(made).toEqual([]);
  expect(readFileSync(join(wt, "back.txt"), "utf8")).toBe("v1\n");
  expect(readFileSync(join(wt, "folder", "app.txt"), "utf8")).toBe("v1\n");
});

test("a build is fetched, kept and checked off the event loop", async () => {
  const { dir, done } = tempHome();
  cleanups.push(done);
  const bytes = crypto.getRandomValues(new Uint8Array(60_000));
  const sums = new Map([["fleetd-linux-x64", sha256Hex(bytes)]]);
  const to = join(dir, "update", "fleetd.next");
  let is = false;
  const made = await onTheLoop(["update/index.ts"], async () => {
    await checkedTo({ get: async () => bytes, stream: async (_, sink) => (await sink(bytes.subarray(0, 7)), sink(bytes.subarray(7))) }, sums, "fleetd-linux-x64", to);
    is = await isBuild(to, sums, "fleetd-linux-x64");
  });
  expect(made).toEqual([]);
  expect(is).toBe(true);
  expect(sha256Hex(readFileSync(to))).toBe(sums.get("fleetd-linux-x64")!);
  expect(fs.statSync(to).mode & 0o777).toBe(0o755);
});

test("no agent's start waits on the event loop for the disk to take its files", async () => {
  const { dir, done } = tempHome();
  const repo = join(dir, "repo");
  gitRepo(repo);
  const service = await SessionService.start(sessionConfig(dir));
  cleanups.push(done);
  const { ok } = hubCalls(() => service);
  try {
    service.attach(() => {});
    await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
    const start = (sessionId: string) => ({
      sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, runId: "r1", prompt: "hello", role: "worker", systemPrompt: "Be brief.",
      mcpRole: "writer",
      mcp: { userServers: false, servers: [{ name: "notes", secrets: { kind: "project", projectId: "p1" }, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "stdio", command: "true", args: [] }, env: [], headers: [] }] },
    });
    // What the node writes once, whichever agent starts first.
    await ok("launch", start("first"));
    await until("the first agent's turn", () => service.store.session("first")?.summary.latestRun?.status === "completed");
    const synced = syncedFirst();
    const made = await onTheLoop(undefined, async () => {
      await ok("launch", start("second"));
      // The hub sends a session's servers once, so the disk holds them before it hears of the start.
      expect(synced.done()).toContain(join(dir, "node", "sessions", "second", "mcp-servers.json"));
      await until("the second agent's turn", () => service.store.session("second")?.summary.latestRun?.status === "completed");
    });
    expect(made.filter((m) => m.startsWith("fsyncSync"))).toEqual([]);
    const at = join(dir, "node", "sessions", "second");
    expect(readFileSync(join(at, "system-prompt.md"), "utf8")).toContain("Be brief.");
    expect(JSON.parse(readFileSync(join(at, "mcp.json"), "utf8")).mcpServers.notes.type).toBe("stdio");
    // A hub that started again sends each session's servers once more: the same ones aren't written again.
    expect(await onTheLoop(["node/secrets/files.ts"], async () => keep(at, kept(at)!))).toEqual([]);
    for (const name of ["env.sh", "settings.json", "mcp-servers.json"]) expect(fs.statSync(join(at, name)).mode & 0o777).toBe(0o600);
  } finally {
    await service.stopAll();
  }
}, 30_000);
