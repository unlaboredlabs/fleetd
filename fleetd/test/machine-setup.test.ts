import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerAll } from "../src/hub/serve/areas.ts";
import { type Builds, type Runner } from "../src/cli/setup/machine.ts";
import { localTarget } from "../src/cli/setup/machine_plan.ts";
import { type Caller, Registry } from "../src/hub/api/registry.ts";
import { machineSetup, type SetupPorts } from "../src/hub/machine_setup/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { caller, testHub } from "./hub-helpers.ts";

/** Another OS than the hub's, of a CPU fleetd has a build for: macOS from a Linux hub, Linux x64 from a Mac. */
const [hubOs, hubArch] = localTarget();
const other: [string, string] = hubOs === "darwin" ? ["linux", "x64"] : ["darwin", hubArch];
const otherAsset = `fleetd-bun-${other[0]}-${other[1]}`;
const sha = (b: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

// Each test builds a hub on a fresh database, migrations and all, and some wait out a background run: a busy shared
// machine takes longer than bun's 5 s.
setDefaultTimeout(20_000);

const probe = () =>
  [
  "home /home/dev",
  "fleetd /home/dev/.fleetd",
  "config /home/dev/.config",
  "user dev",
  "uid 1000",
  `os ${otherOs ? (other[0] === "darwin" ? "Darwin" : "Linux") : "Linux"}`,
  `arch ${(otherOs ? other[1] : process.arch) === "x64" ? "x86_64" : "arm64"}`,
  "path /usr/bin:/bin",
  "claude /home/dev/.local/bin/claude",
  "claude_version 2.1.314 (Claude Code)",
  "linger yes",
  "loaded_unit ",
  "gui unknown",
  ...(otherOs && hasBuild ? [`digest /home/dev/.fleetd/bin/fleetd ${sha(otherAsset)}`] : []),
  ].join("\n");

type Ran = { host: string; command: string; stdin?: string };

let t: ReturnType<typeof testHub>;
let tools: Registry;
let ran: Ran[];
let fail: string | undefined;
let noSystemd: boolean;
let logins: (string | undefined)[];
let statusAsked: string[];
let otherOs: boolean;
let hasBuild: boolean;
let missing: boolean;
let asked: [string, string][];
const admin = caller("admin", true);

/** The machine: the probe answers `probe`, `node join` brings its node online at the hub, the rest exits 0. */
const machine: Runner = {
  async run(target, command, stdin) {
    ran.push({ host: target.host, command, ...(stdin === undefined ? {} : { stdin: new TextDecoder().decode(stdin) }) });
    if (noSystemd && command.includes("systemctl --user enable")) return { code: 127, stdout: "", stderr: "sh: 1: systemctl: not found" };
    if (fail !== undefined && command.includes(fail)) {
      return { code: 1, stdout: "", stderr: "mkdir: cannot create directory: Permission denied" };
    }
    if (command.startsWith("H=$HOME")) return { code: 0, stdout: probe(), stderr: "" };
    if (command.includes("auth status --json")) return { code: 0, stdout: '{"loggedIn":true}', stderr: "" };
    if (command.includes("--token-file")) {
      const id = target.host.split("@").pop()!.split(".")[0]!;
      const seen = new Date(Date.now() + 60_000).toISOString();
      store(t.hub).machineUpsert({ machineId: id, name: id, tags: [], status: "online", lastSeenAt: seen, nodeVersion: "0.1.0" } as never);
      return { code: 0, stdout: "enrolled", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  },
};

/** The release builds: each asked-for one is the asset's name as its bytes, unless `missing`. */
const builds: Builds = {
  async digest(version, asset) {
    if (missing) throw new Error(`no ${asset} of fleetd ${version} to copy to the machine: the release has none. Fix: run a released fleetd on the workspace's machine`);
    return sha(asset);
  },
  async build(version, asset) {
    asked.push([version, asset]);
    if (missing) throw new Error(`no ${asset} of fleetd ${version} to copy to the machine: the release has none. Fix: run a released fleetd on the workspace's machine`);
    return new TextEncoder().encode(asset);
  },
};

const ports: SetupPorts = {
  runner: () => machine,
  exe: () => import.meta.path,
  builds: () => builds,
  hosts: async () => [
    ["builder-1", "lab"],
    [
      { name: "mac-mini", dnsName: "mac-mini.tail1234.ts.net" },
      { name: "lab", dnsName: "lab.tail1234.ts.net" },
    ],
  ],
  // The node's login: it starts with a URL, and takes only the code `abc#s1`.
  async claudeLogin(_hub, m, code) {
    logins.push(code);
    if (m === "bare") return { ok: false, message: "fleetd couldn't install Claude Code: no network. Fix: check that this machine reaches https://claude.ai" };
    if (code === undefined) {
      return { ok: true, message: "sign in at the URL, then give the code it shows", loginUrl: "https://claude.ai/oauth/authorize?state=s1" };
    }
    return code === "abc#s1" ? { ok: true, message: "Login successful." } : { ok: false, message: "claude auth login failed: Invalid code" };
  },
  // Antigravity's: `signed` is signed in already; `lab` starts with a URL and takes only `g#1`.
  async antigravityLogin(_hub, m, code) {
    logins.push(code);
    if (m === "signed") return { ok: true, message: "Antigravity is signed in (Google AI Pro)", signedIn: "Google AI Pro" };
    if (code === undefined) return { ok: true, message: "sign in at the URL, then give the code it shows", loginUrl: "https://accounts.google.com/o/oauth2/auth?state=g1" };
    return code === "g#1" ? { ok: true, message: "Antigravity is signed in (Google AI Pro)", signedIn: "Google AI Pro" } : { ok: false, message: "agy acp --login failed: invalid code" };
  },
  // `signed` is signed in, `lab` isn't, `old`'s node can't say, and `mac` can't sign Antigravity in at all.
  async antigravityStatus(_hub, m) {
    statusAsked.push(m);
    if (m === "mac") return undefined;
    if (m === "old") return { checked: false };
    return m === "signed" ? { checked: true, signedIn: "Google AI Pro" } : { checked: true };
  },
};

beforeEach(() => {
  t = testHub(Date.now());
  writeFileSync(
    join(t.home, "setup.json"),
    JSON.stringify({
      listen: "127.0.0.1:4790",
      url: "http://devbox.example.ts.net:4790",
      unitSuffix: "",
      gitIdentity: { name: "ada-lovelace", email: "1+ada-lovelace@users.noreply.github.com" },
      machines: {},
    }),
  );
  machineSetup(t.hub).setPorts(ports);
  tools = new Registry();
  registerAll(tools);
  ran = [];
  fail = undefined;
  noSystemd = false;
  logins = [];
  statusAsked = [];
  otherOs = false;
  hasBuild = false;
  missing = false;
  asked = [];
});
afterEach(() => t.done());

async function call(name: string, input: unknown, as: Caller = admin): Promise<Record<string, any>> {
  const r = await tools.call(t.hub, as, name, input);
  if ("error" in r) throw r.error.kind === "tool" ? r.error.error : new Error(`${r.error.kind}: ${JSON.stringify(r.error)}`);
  return r.output as Record<string, any>;
}

const setupJson = () => JSON.parse(readFileSync(join(t.home, "setup.json"), "utf8"));

test("adds a machine step by step with events", async () => {
  const finished = Promise.withResolvers<void>();
  const unsubscribe = events(t.hub).subscribe((event) => {
    if (event.type === "machine_add.step" && (event.data as { state: string }).state !== "running") finished.resolve();
  });
  const out = await call("machine_add", { host: "builder-1" });
  expect(out.run.state).toBe("running");
  const runId = out.run.runId as string;
  expect(runId).toMatch(/^M[0-9a-f]{32}$/);
  await finished.promise;
  unsubscribe();
  const run = (await call("machine_add_status", { runId })).runs[0];
  expect(run.state).toBe("done");
  expect(run.loggedIn).toBe(true);
  const steps = run.steps as { title: string; state: string }[];
  expect(steps[0]!.title).toBe("read the machine's state (read-only)");
  expect(steps.every((s) => s.state === "done")).toBe(true);

  // The one-time token went to the enroll step's stdin, and nowhere into the run.
  const token = ran.find((r) => r.command.includes("--token-file"))!.stdin!;
  expect(token).toMatch(/^fle_/);
  expect(JSON.stringify(run)).not.toContain(token.trim());
  expect(ran.every((r) => r.host === "builder-1")).toBe(true);

  // Recorded for machine remove, and the hub sees the machine.
  expect(setupJson().machines["builder-1"].sshHost).toBe("builder-1");
  expect(store(t.hub).machineGet("builder-1")).toBeDefined();

  // Each step started and ended out loud, for the app to read the run again.
  const seen = events(t.hub).page(0, ["machine_add.step"]).events;
  expect(seen.length).toBeGreaterThanOrEqual(2 * steps.length);
  expect(seen.every((e) => (e.data as { runId: string }).runId === runId)).toBe(true);
  expect(seen.at(-1)!.summary).toBe("Added builder-1");
  expect(seen.at(-1)!.data).toEqual({ runId, machineId: "builder-1", state: "done" });
  expect((await call("machine_add_status", {})).runs.length).toBe(1);
  expect((await call("machine_add_status", { runId: `M${"0".repeat(32)}` })).next).toStartWith("No such run");
});

test("only an admin's device adds or removes", async () => {
  for (const who of [caller("admin"), caller("operate", true)]) {
    for (const [tool, input] of [
      ["machine_add_plan", { host: "builder-1" }],
      ["machine_add", { host: "builder-1" }],
      ["machine_add_status", {}],
      ["machine_hosts", {}],
      ["machine_remove", { machineId: "builder-1" }],
      ["machine_join", { machineId: "builder-1" }],
      ["machine_claude_login", { machineId: "builder-1" }],
      ["machine_antigravity_login", { machineId: "builder-1" }],
    ] as const) {
      await expect(call(tool, input, who)).rejects.toMatchObject({ code: "forbidden" });
    }
  }
  expect(ran).toEqual([]);
});

test("a sign-in to Claude that a machine couldn't start says that machine's own fix", async () => {
  store(t.hub).machineUpsert({ machineId: "bare", name: "bare", tags: [], status: "online", lastSeenAt: new Date().toISOString(), nodeVersion: "1" } as never);
  await expect(call("machine_claude_login", { machineId: "bare" })).rejects.toMatchObject({
    message: "fleetd couldn't install Claude Code: no network.",
    fix: "check that this machine reaches https://claude.ai",
  });
});

test("provider status asks only readable machines that run agents", async () => {
  for (const machineId of ["signed", "screens", "hidden"]) {
    store(t.hub).machineUpsert({ machineId, name: machineId, status: "online", lastSeenAt: new Date().toISOString(), nodeVersion: "1" });
  }
  t.hub.db.conn.query("INSERT INTO machine_roles (machine_id, agents, sessions) VALUES ('screens', 0, 1)").run();
  const reader: Caller = { ...admin, grants: [{ role: "read", machines: ["signed", "screens"] }] };
  const result = await call("antigravity_status", {}, reader);
  expect(result.machines).toEqual([{ machineId: "signed", checked: true, signedIn: "Google AI Pro" }]);
  expect(statusAsked).toEqual(["signed"]);
});

test("a machine that runs leads is removed without force, keeps its bots, and tells open apps", async () => {
  store(t.hub).machineUpsert({ machineId: "lab-a", name: "lab-a", tags: [], status: "online", lastSeenAt: new Date().toISOString(), nodeVersion: "1" } as never);
  t.hub.db.conn.query("INSERT INTO node_keys (machine_id, pub_key) VALUES ('lab-a', 'k')").run();
  t.hub.db.conn
    .query("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES ('lab-a', 'p1', 'lead-1', 't', 1)")
    .run();
  const out = await call("machine_remove", { machineId: "lab-a" });
  expect(out.machineId).toBe("lab-a");
  expect(out.revoked).toBe(true);
  // lab-a joined by itself, so nothing ran on it: only the hub's side.
  expect(out.steps).toEqual([]);
  expect(ran).toEqual([]);
  expect(out.next).toContain("was not set up by fleetd machine add from this workspace");
  expect(out.next).toContain("your bots stay and carry on on another machine.");
  expect(store(t.hub).machineGet("lab-a")).toBeUndefined();
  // Bots are not tied to a machine: Shop stays in the workspace to carry on elsewhere.
  expect(store(t.hub).projectsList("lab-a").map((p) => p.projectId)).toEqual(["p1"]);
  const removed = events(t.hub).page(0, ["machine.removed"]).events;
  expect(removed.map((e) => [e.machineId, e.summary])).toEqual([["lab-a", "lab-a was removed from the workspace"]]);
});
