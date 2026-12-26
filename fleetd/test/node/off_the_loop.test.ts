// The node answers on one thread, and a call that waits for the disk on it holds up every agent of the machine for as
// long as the disk is busy. What moves many bytes or looks into every session's folder does it elsewhere: here each
// such piece of work runs with the synchronous file calls watched, and none may come from its source file.
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { keep, kept } from "../../src/node/actions/mcp.ts";
import { writePolicyText } from "../../src/node/browser/agent_browser.ts";
import { Downloads, DOWNLOADS_KEPT_MS, downloadsDir, sweepDownloads } from "../../src/node/browser/downloads.ts";
import { DiskRecordings } from "../../src/node/browser/record.ts";
import type { Meta } from "../../src/node/browser/recording.ts";
import { clearLocalAssignments, controlPath, sessionDir } from "../../src/node/device/agent_device.ts";
import { DiskDesktopRecordings } from "../../src/node/desktop/disk_recordings.ts";
import { ownerOf, runsDir, sweepRuns } from "../../src/node/device/runs.ts";
import { sdkAt } from "../../src/node/device/sdk.ts";
import { MacClient, worktreeOf } from "../../src/node/mac_tool/client.ts";
import { Host } from "../../src/node/mac_tool/host.ts";
import { forwarderDir, installForwarder, installShim, refreshForwarders } from "../../src/node/mac_tool/shim.ts";
import { loadOrCreateBoxKey, NodeBoxKey } from "../../src/node/identity.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { Keeper } from "../../src/node/share/keep.ts";
import { Storage } from "../../src/node/storage.ts";
import { fetch as fetchBuild, stage } from "../../src/node/update/index.ts";
import { uploads } from "../../src/node/uploads.ts";
import { keptFile, keptText, readKept } from "../../src/shared/share_kept.ts";
import { publicKeyOf } from "../../src/shared/sealed_box.ts";
import { checkedTo, isBuild, sha256Hex } from "../../src/update/index.ts";
import { Kept } from "../../src/update/running.ts";
import { tempHome } from "../helpers.ts";
import { ledgerOn } from "./ledger.ts";
import { gitRepo, hubCalls, sealer, sessionConfig, syncedFirst, until } from "./session-kit.ts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

const WAITS = ["openSync", "readSync", "writeSync", "fsyncSync", "copyFileSync", "writeFileSync", "readFileSync", "readdirSync", "renameSync", "rmSync", "mkdirSync", "mkdtempSync", "unlinkSync", "rmdirSync", "appendFileSync", "chmodSync", "symlinkSync", "linkSync", "utimesSync", "truncateSync", "ftruncateSync"] as const;

/** Runs `work`; the synchronous file calls and spawns made meanwhile from one of `sources` (any of ours if none is
 * named), but for those of the stand-in Mac, which would be another machine's. */
async function onTheLoop(sources: string[] | undefined, work: () => Promise<unknown>): Promise<string[]> {
  const made: string[] = [];
  const watch = (owner: Record<string, unknown>, name: string) => {
    const real = owner[name] as (...args: unknown[]) => unknown;
    return spyOn(owner as Record<string, () => unknown>, name).mockImplementation(((...args: unknown[]) => {
      const stack = new Error().stack ?? "";
      const from = stack.match(/\/src\/([\w/]+\.ts)/)?.[1] ?? "";
      const answer = real(...args);
      // A folder that was there already is only looked at.
      const looked = name === "mkdirSync" && answer === undefined;
      // Nothing the kernel answers for its processes is on a disk.
      const memory = String(args[0]).startsWith("/proc");
      const call = name === "openSync" ? `${name}(${args[1] ?? "r"})` : name;
      if ((sources ? sources.includes(from) : from) && !looked && !memory && !stack.includes("mac_tool/host.ts")) made.push(`${call} in ${from}`);
      return answer;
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

test("an update keeps the running build and puts the new one in place off the event loop", async () => {
  const { dir, done } = tempHome();
  cleanups.push(done);
  const [exe, home, asset] = [join(dir, "fleetd"), join(dir, "node"), "fleetd-linux-x64"];
  const bytes = crypto.getRandomValues(new Uint8Array(60_000));
  const update = { version: "1.1.0", channel: "edge", build: "1.1.0", sha256: { [asset]: sha256Hex(bytes) } };
  const place = { home, exe, services: [{ name: "fleetd-node", unit: "node" }], running: "1.0.0", releaseBuild: true, flavour: "bun" as const, asset };
  const feed = { signers: [], get: async () => bytes };
  writeFileSync(exe, "the build that runs");
  const runs = Kept.open(exe);
  cleanups.push(() => runs.close());
  const made = await onTheLoop(["node/update/index.ts", "update/index.ts", "update/running.ts"], async () => {
    await fetchBuild(update, place, feed);
    expect(existsSync(join(home, "update", "fleetd.next"))).toBe(true);
    await stage(update, place, feed, () => runs.read());
  });
  // The kept checksums are a line of text; a leftover of the Rust build is only looked for.
  expect(made.filter((m) => !["readFileSync in node/update/index.ts", "rmSync in update/index.ts"].includes(m))).toEqual([]);
  expect(readFileSync(exe)).toEqual(Buffer.from(bytes));
  expect(readFileSync(join(home, "update", "fleetd.prev"), "utf8")).toBe("the build that runs");
  expect(fs.statSync(join(home, "update", "fleetd.prev")).mode & 0o777).toBe(0o755);
  expect(fs.readdirSync(join(home, "update"))).toEqual(["fleetd.prev"]);
});

test("no agent's start changes a file on the event loop", async () => {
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
    // A file system's journal takes every change in turn, and while the disk is busy each waits for it, synced or not.
    // Reading a small file waits for nothing once it was read before.
    expect(made.filter((m) => !/^(readFileSync|readdirSync|readSync|openSync\(r\)) /.test(m))).toEqual([]);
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

// On the devbox the link came back at a busy moment, and writing these one after another held the node up for 2.8 s.
test("the keys and sign-ins the workspace hands a machine at each link are kept off the event loop, and only once", async () => {
  const { dir, done } = tempHome();
  const home = join(dir, "node");
  mkdirSync(home);
  const boxKey = loadOrCreateBoxKey(home);
  const sealed = sealer(boxKey);
  const service = await SessionService.start(sessionConfig(dir, { boxKey }));
  cleanups.push(done);
  const { ok } = hubCalls(() => service);
  const person = "p_aaaaaaaa";
  const chatgpt = { version: 1, access_token: "made-up", refresh_token: "made-up-refresh", id_token: "made-up", expires_at_ms: Date.now() + 3_600_000, account_id: "acct-1" };
  const grok = { "https://auth.x.ai::made-up": { key: "made-up", refresh_token: "made-up-refresh", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
  const key = (name: string) => ({ sealed: sealed(`made-up-${name}`) });
  const link = async () => {
    await ok("tool_options", { tools: [{ tool: "codex", flags: [], variables: ["SHOP_REGION"] }] });
    await ok("tool_variable", { tool: "codex", name: "SHOP_REGION", set: key("region") });
    await ok("claude_account_secret", { account: { kind: "hub" }, set: key("claude") });
    await ok("claude_account_secret", { account: { kind: "person", personId: person }, set: key("claude-person") });
    for (const op of ["gemini_key", "openai_key", "xai_key"]) await ok(op, { set: key(op) });
    await ok("connection_key", { connectionId: "abcd1234", set: { ...key("endpoint"), endpoint: "https://models.example/v1" } });
    await ok("onepassword_token", { personId: person, ...key("onepassword") });
    await ok("model_signin_secret", { provider: "openai", personId: person, set: { sealed: sealed(JSON.stringify(chatgpt)) } });
    await ok("model_signin_secret", { provider: "xai", personId: person, set: { sealed: sealed(JSON.stringify(grok)) } });
  };
  const writers = ["node/secrets/files.ts", "node/config.ts", ...["accounts", "connections", "model_signin", "onepassword", "tool_options"].map((f) => `node/actions/${f}.ts`)];
  const files = () => fs.readdirSync(home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && /^(claude-accounts|gemini-key|openai-key|xai-key|connections|onepassword-tokens|model-accounts|tool-options)/.test(join(f.parentPath, f.name).slice(home.length + 1))).map((f) => join(f.parentPath, f.name)).sort();
  try {
    const first = syncedFirst();
    const made = await onTheLoop(writers, link);
    expect(made.filter((m) => !/^(readFileSync|readdirSync|openSync\(r\)) /.test(m))).toEqual([]);
    // Each on the disk before the workspace hears that it is kept.
    expect(first.done().sort()).toEqual(files());
    expect(files()).toHaveLength(12);
    for (const file of files()) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const renamed: string[] = [];
    const again = syncedFirst((target) => renamed.push(target));
    await link();
    again.done();
    expect(renamed).toEqual([]);
    // The last one sent is the one kept, though none waits for the one before.
    await Promise.all([ok("gemini_key", { set: key("second") }), ok("gemini_key"), ok("gemini_key", { set: key("third") })]);
    expect(JSON.parse(readFileSync(join(home, "gemini-key.json"), "utf8")).value).toBe("made-up-third");
    await Promise.all([ok("onepassword_token", { personId: person, ...key("other") }), ok("onepassword_token", { personId: person })]);
    expect(existsSync(join(home, "onepassword-tokens", `${person}.json`))).toBe(false);
  } finally {
    await service.stopAll();
  }
});

test("a browser session keeps its recording, downloads and policy off the event loop", async () => {
  const { dir: home, done } = tempHome();
  mkdirSync(join(home, "node"));
  const db = new Database(":memory:");
  const storage = new Storage(join(home, "node"), ledgerOn(db));
  cleanups.push(done);
  const root = join(home, "node", "browser", "recordings");
  const heard: Record<string, unknown>[] = [];
  const hub = async (_thread: string, _cwd: string, op: string, args: Record<string, unknown>) => {
    heard.push({ op, ...args });
    return { bytes: Number(args.offset ?? 0) + Buffer.from(String(args.dataB64 ?? ""), "base64").length };
  };
  const recordings = new DiskRecordings(root, hub, () => undefined, [1280, 800]);
  const downloads = new Downloads(downloadsDir(join(home, "node"), "B1"));
  const elsewhere = join(home, "report.pdf");
  writeFileSync(elsewhere, "%PDF");
  const made = await onTheLoop(undefined, async () => {
    const recording = await recordings.open({ sessionId: "B1", threadId: "s1", cwd: home, purpose: "look", startedAt: new Date(0).toISOString(), credentialsFilled: 0 } as Meta);
    for (const line of ["one", "two", "a secret"]) recording.append("actions", line);
    recording.filled(1);
    await downloads.ready();
    downloads.began({ guid: "g1", suggestedFilename: "report.pdf" });
    expect(await downloads.progress({ guid: "g1", state: "completed", filePath: elsewhere })).toBe(true);
    await writePolicyText(join(home, "node"), "s1", "{}");
    await recording.end({ endedAt: new Date(1000).toISOString(), credentialsFilled: 1 } as never, { text: (t: string) => t.replace("a secret", "***") } as never, 1000);
    await until("the recording's end at the hub", () => heard.find((h) => h.state === "recorded"));
    await until("its folder gone", () => !existsSync(join(root, "B1")) || undefined);
  });
  await storage.close();
  db.close();
  expect(made.filter((m) => !/^(readFileSync|readdirSync|readSync|openSync\(r\)) /.test(m))).toEqual([]);
  // Its lines in the order they were said, scrubbed once more, before a piece of it goes.
  const sent = heard.filter((h) => h.op === "browser_recording_part").map((h) => Buffer.from(String(h.dataB64), "base64").toString());
  expect(sent).toEqual(["one\ntwo\n***\n"]);
  expect(readFileSync(join(downloads.dir, "report.pdf"), "utf8")).toBe("%PDF");
});

// A machine short of memory lets go of what it knew of a folder, and the next look reads it from the disk again: on a
// busy one the looks of one minute took over five seconds.
test("what the node looks at every few seconds and every minute, it looks at off the event loop", async () => {
  const { dir: root, done } = tempHome();
  const home = join(root, "node");
  mkdirSync(join(home, "hosts", "s1"), { recursive: true });
  const db = new Database(":memory:");
  const storage = new Storage(home, ledgerOn(db));
  cleanups.push(done);
  const ended = new Date().toISOString();
  const recorded = (kind: string, id: string) => {
    const dir = join(home, kind, "recordings", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "session.json"), JSON.stringify({ sessionId: id, threadId: "s1", cwd: home, purpose: "look", startedAt: ended, endedAt: ended, credentialsFilled: 0 }));
    writeFileSync(join(dir, "actions.jsonl"), "{}\n");
    return dir;
  };
  const waiting = [recorded("browser", "B1"), recorded("desktop", "D1")];
  const old = downloadsDir(home, "B2");
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "report.pdf"), "%PDF");
  const sdk = sdkAt(home);
  const run = join(runsDir(sdk), "5554-0000000000aa");
  mkdirSync(run, { recursive: true });
  // An emulator of the machine's boot before this one.
  const linux = process.platform === "linux";
  if (linux) writeFileSync(join(run, "owner.json"), JSON.stringify({ ...ownerOf(process.pid)!, boot: "an earlier one" }));
  const hub = async (_thread: string, _cwd: string, _op: string, args: Record<string, unknown>) => ({ bytes: Number(args.offset ?? 0) + Buffer.from(String(args.dataB64 ?? ""), "base64").length });
  const keeper = new Keeper(join(home, "hosts"), { now: Date.now, boxed: () => false });
  // A port whose server fleetd started, one whose server isn't found yet, and one whose link ended.
  const kept = (session: string) => keptFile(join(home, "hosts", session));
  const untilMs = Date.now() + 60_000;
  const server = Bun.spawn(["sleep", "60"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  cleanups.push(() => server.kill("SIGKILL"));
  const { pid } = server;
  writeFileSync(kept("s1"), keptText([{ port: 4173, untilMs, group: { pid, pgid: pid }, owned: true }, { port: 4174, untilMs }]));
  writeFileSync(kept("s2"), keptText([{ port: 4175, untilMs: 1 }]));
  const made = await onTheLoop(undefined, async () => {
    await keeper.tick();
    await keeper.sync([4173, 4174].map((port) => ({ thread: "s1", port, untilMs: untilMs + 1 })));
    expect(await uploads(home)).toBe(2);
    await new DiskRecordings(join(home, "browser", "recordings"), hub, () => undefined, [1280, 800]).sweep([], Date.now());
    await new DiskDesktopRecordings(join(home, "desktop", "recordings"), hub, () => undefined).sweep([], Date.now());
    await sweepDownloads(home, [], Date.now() + 2 * DOWNLOADS_KEPT_MS);
    expect(await sweepRuns(sdk)).toBe(linux ? 1 : 0);
  });
  await storage.close();
  db.close();
  expect(made).toEqual([]);
  expect(readKept(readFileSync(kept("s1"), "utf8"))).toMatchObject([{ port: 4173, untilMs: untilMs + 1, owned: true, group: { pid } }, { port: 4174, untilMs: untilMs + 1 }]);
  expect(existsSync(kept("s2"))).toBe(false);
  for (const dir of [...waiting, old, ...(linux ? [run] : [])]) expect([dir, existsSync(dir)]).toEqual([dir, false]);
});
