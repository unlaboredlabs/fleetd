// Settings › AI & models › Flags and variables on the hub, against two machines that keep them as real ones do: who may
// change them, what is refused, that nothing is saved unless the tool started, that a value is in no answer, event, log
// or row, how machines that were away or join later get them, and the note when an updated tool drops one.
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Registry } from "../src/hub/api/registry.ts";
import { spread } from "../src/hub/claude_accounts/spread.ts";
import { leads } from "../src/hub/leads/index.ts";
import { fakeNodePort } from "../src/hub/link/node_port.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { noteStart } from "../src/hub/tool_options/follow.ts";
import { agentMachines, bring, toolOptions } from "../src/hub/tool_options/index.ts";
import { applyToolOptions, applyToolVariable, optionsFor, toolVariable, tryToolOptions } from "../src/node/actions/tool_options.ts";
import { loadOrCreateBoxKey, type NodeBoxKey } from "../src/node/identity.ts";
import type { Start } from "../src/node/runner/tool_start.ts";
import type { HubEvent, ToolOptionsGetOutput, ToolOptionsSetOutput } from "../src/shared/contracts.ts";
import { CAP_TOOL_OPTIONS } from "../src/shared/node_link.ts";
import { seal } from "../src/shared/sealed_box.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

const OWNER = caller("admin", true, { personId: "p-own", name: "Own" });
const MEMBER = caller("operate", true, { personId: "p-mem", name: "Mem" });
const SECRET = "marked-value-0123456789abcdef";
const MACHINES = ["lab-a", "lab-b"];
type Machine = { home: string; box: NodeBoxKey; up: boolean; can: boolean; broken: boolean; keeps: (name: string) => boolean; refuses: Set<string>; bin: string };

const env = { HOME: "/nonexistent", PATH: "/usr/bin:/bin" };
/** The tool on `m`: it starts unless given something it refuses. */
const starts = (m: Machine): Start => async (_tool, _program, _env, flags, variables) => {
  if (m.broken) return "no such library";
  const bad = [...flags.map(([w]) => w!), ...variables.map(([n]) => n)].find((n) => m.refuses.has(n));
  return bad === undefined ? undefined : `error: unexpected argument '${bad}' found`;
};

async function answer(m: Machine, call: Record<string, any>): Promise<Record<string, unknown>> {
  switch (call.op) {
    case "tool_options":
      await applyToolOptions(m.home, call.tools);
      return { kind: "tool_options_saved" };
    case "tool_variable": {
      if (call.set && !m.keeps(call.name)) throw new Error("the disk is full");
      const fingerprint = await applyToolVariable(m.home, call.tool, call.name, call.set, m.box);
      return { kind: "tool_variable_saved", ...(fingerprint ? { fingerprint } : {}) };
    }
    case "tool_variable_reseal": {
      const held = toolVariable(m.home, call.tool, call.name);
      return { kind: "secret_resealed", ...(held ? { sealed: Buffer.from(seal(Buffer.from(call.to, "base64"), Buffer.from(held))).toString("base64") } : {}) };
    }
    case "tool_try":
      return { kind: "tool_tried", ...(await tryToolOptions({ home: m.home, boxKey: m.box, claudeBin: "claude", env }, call as never, starts(m), async () => m.bin)) };
    default:
      throw new Error(`unexpected ${call.op}`);
  }
}

function rig() {
  const t = testHub();
  cleanups.push(t.done);
  t.hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-own', 'Own', 'owner', 0), ('p-mem', 'Mem', 'member', 0)");
  const machines = new Map<string, Machine>();
  const join_ = (id: string) => {
    const home = join(t.home, id);
    mkdirSync(home);
    const box = loadOrCreateBoxKey(home);
    machines.set(id, { home, box, up: true, can: true, broken: false, keeps: () => true, refuses: new Set(), bin: process.execPath });
    store(t.hub).machineUpsert({ machineId: id, name: id, nodeVersion: "1", status: "online", lastSeenAt: "2026-11-08T10:00:00.000Z", boxPubKey: box.publicKey() } as never);
  };
  MACHINES.forEach(join_);
  const calls: Record<string, any>[] = [];
  t.hub.area("node_port", () =>
    fakeNodePort({
      linkId: (m) => (machines.get(m)?.up ? "L-1" : undefined),
      can: (m, cap) => cap === CAP_TOOL_OPTIONS && machines.get(m)?.can === true,
      async request(m, frame) {
        const call = frame.call as Record<string, any>;
        calls.push({ machine: m, ...call });
        try {
          return { result: { ok: await answer(machines.get(m)!, call) } };
        } catch (e) {
          return { result: { err: { message: (e as Error).message } } };
        }
      },
    }),
  );
  const tools = new Registry();
  registerAll(tools);
  const said: unknown[] = [];
  const call = async <T>(tool: string, input: unknown, who = OWNER): Promise<T> => {
    const out = await tools.call(t.hub, who, tool, input);
    said.push(out);
    if ("output" in out) return out.output as T;
    throw out.error.kind === "tool" ? out.error.error : new Error(`${out.error.kind}: ${"message" in out.error ? out.error.message : tool}`);
  };
  const heard: HubEvent[] = [];
  events(t.hub).subscribe((e) => void heard.push(e));
  const sealed = (value = SECRET, on = [...machines.keys()]) => on.map((machineId) => ({ machineId, sealed: Buffer.from(machines.get(machineId)!.box.seal(Buffer.from(value))).toString("base64") }));
  const set = async (tool: string, flags: string, variables: { name: string; sealed?: unknown }[] = [], who = OWNER) => {
    t.clock.ms += 1000;
    return await call<ToolOptionsSetOutput>("tool_options_set", { tool, flags, variables }, who);
  };
  const read = (who = OWNER) => call<ToolOptionsGetOutput>("tool_options_get", {}, who);
  const of = async (tool: string) => (await read()).tools.find((x) => x.tool === tool)!;
  /** A session of `tool` starting on `machine`, as its node tells the hub. */
  const session = async (machine: string, tool = "codex", threadId = "t-1") => {
    const m = machines.get(machine)!;
    t.clock.ms += 1000;
    const given = await optionsFor(m.home, tool as never, "claude", env, starts(m), async () => m.bin);
    if (given.start) noteStart(t.hub, { machineId: machine, threadId }, { ...given.start, at: new Date(Number(t.hub.clock.now())).toISOString() });
    return given;
  };
  return { ...t, machines, calls, said, heard, call, sealed, set, read, of, session, join: join_ };
}
const values = (k: ReturnType<typeof rig>, tool: string, name: string) => [...k.machines.values()].map((m) => toolVariable(m.home, tool as never, name));

test("an owner's flags and variables are tried once, then on every machine, and each session starts with them", async () => {
  const k = rig();
  expect((await k.read()).tools.map((t) => [t.name, t.flags, t.variables])).toEqual(["Claude Code", "Codex", "Antigravity", "Grok Build", "OpenCode"].map((n) => [n, "", []]));
  const out = await k.set("codex", " --search  --foo 'a b' ", [{ name: "SHOP_REGION", sealed: k.sealed() }]);
  expect(out).toEqual({ tool: { tool: "codex", name: "Codex", flags: "--search  --foo 'a b'", variables: [{ name: "SHOP_REGION" }] }, next: "Codex started with them. Each session uses them from its next start." });
  expect(k.calls.filter((c) => c.op === "tool_try").map((c) => c.machine)).toEqual(["lab-a"]);
  expect(values(k, "codex", "SHOP_REGION")).toEqual([SECRET, SECRET]);
  for (const m of MACHINES) expect(await k.session(m)).toMatchObject({ flags: [["--search"], ["--foo", "a b"]], variables: [["SHOP_REGION", SECRET]], start: { dropped: [], missing: [] } });
  expect((await k.session("lab-a", "claude")).start).toBeUndefined();
  // A value not typed again stays; a variable not named goes, from the machines too.
  await k.set("codex", "", [{ name: "SHOP_REGION" }, { name: "OTHER", sealed: k.sealed("other-value") }]);
  expect(values(k, "codex", "SHOP_REGION")).toEqual([SECRET, SECRET]);
  await k.set("codex", "--search", [{ name: "OTHER" }]);
  expect(values(k, "codex", "SHOP_REGION")).toEqual([undefined, undefined]);
  const tried = k.calls.length;
  expect(await k.set("codex", "")).toMatchObject({ tool: { flags: "", variables: [] }, next: "Codex starts with fleetd's own flags and variables alone." });
  expect(k.calls.slice(tried).some((c) => c.op === "tool_try")).toBe(false);
  expect(values(k, "codex", "OTHER")).toEqual([undefined, undefined]);
  expect(k.hub.db.conn.query("SELECT * FROM tool_options").all()).toEqual([]);
});

test("a member reads them and changes none", async () => {
  const k = rig();
  await k.set("codex", "--search", [{ name: "SHOP_REGION", sealed: k.sealed() }]);
  const before = await k.read();
  expect(before.canEdit).toBe(true);
  expect(await k.read(MEMBER)).toEqual({ ...before, canEdit: false });
  const asked = k.calls.length;
  await expect(k.set("codex", "", [], MEMBER)).rejects.toThrow("lacks the admin role");
  await expect(k.set("codex", "", [], { ...MEMBER, grants: OWNER.grants })).rejects.toThrow("Only the workspace's owners and admins change the coding tools' flags and variables.");
  // An agent's or a lead's key is no person's, whatever it may do.
  await expect(k.set("codex", "", [], caller("admin"))).rejects.toThrow();
  expect(k.calls.length).toBe(asked);
  expect(await k.read()).toEqual(before);
});

test("fleetd's own flags and variables are refused with the reason, before any machine is asked", async () => {
  const k = rig();
  const refused = async (tool: string, flags: string, names: string[] = []) => {
    const e = await k.set(tool, flags, names.map((name) => ({ name, sealed: k.sealed() }))).then(() => undefined, (error: Error) => error.message);
    return e;
  };
  expect(await refused("claude", "--permission-mode plan")).toBe("--permission-mode can't be set here. fleetd decides what it may do and which folders it works in.");
  expect(await refused("codex", "-c model=x")).toBe("-c can't be set here. fleetd starts it on the model picked in AI & models.");
  expect(await refused("grok", "word")).toContain("Start with a flag");
  expect(await refused("claude", "", ["ANTHROPIC_API_KEY"])).toBe("ANTHROPIC_API_KEY can't be set here. Keys, sign-ins and addresses are set in AI & models, so work is paid by the right account.");
  expect(await refused("opencode", "", ["LD_PRELOAD"])).toContain("runs code");
  expect(await refused("opencode", "", ["A", "A"])).toBe("A is there twice.");
  expect(await refused("nothing", "")).toBe("fleetd runs no coding tool by that name.");
  await expect(k.set("codex", "", [{ name: "SHOP_REGION" }])).rejects.toThrow("SHOP_REGION has no value.");
  await expect(k.set("codex", "", [{ name: "SHOP_REGION", sealed: [] }])).rejects.toThrow("SHOP_REGION has no value.");
  await expect(k.set("codex", "", [{ name: "SHOP_REGION", sealed: [{ machineId: "lab-a", sealed: SECRET }] }])).rejects.toThrow("sealed box");
  expect(k.calls).toEqual([]);
  expect(k.hub.db.conn.query("SELECT * FROM tool_options").all()).toEqual([]);
});

test("what the tool doesn't start with is not saved, in its own words; the value is in no answer, event, log or row", async () => {
  const k = rig();
  const logged: string[] = [];
  const spies = (["log", "warn", "error", "info"] as const).map((level) => spyOn(console, level).mockImplementation((...a: unknown[]) => void logged.push(a.map((x) => (x instanceof Error ? `${x.stack}` : Bun.inspect(x))).join(" "))));
  try {
    await k.set("codex", "--search", [{ name: "SHOP_REGION", sealed: k.sealed() }]);
    for (const m of k.machines.values()) m.refuses.add("--nope").add("SHOP_ZONE");
    const kept = await k.read();
    expect(await k.set("codex", "--search --nope", [{ name: "SHOP_REGION" }])).toMatchObject({ failure: "error: unexpected argument '--nope' found", tool: { flags: "--search" }, next: "Nothing was saved." });
    expect((await k.set("codex", "", [{ name: "SHOP_ZONE", sealed: k.sealed("marked-value-two") }])).failure).toContain("SHOP_ZONE");
    expect(await k.read()).toEqual(kept);
    expect(values(k, "codex", "SHOP_ZONE")).toEqual([undefined, undefined]);
    expect(values(k, "codex", "SHOP_REGION")).toEqual([SECRET, SECRET]);
    // A machine the tool doesn't start on at all can't tell: the next one does.
    k.machines.get("lab-a")!.broken = true;
    expect((await k.set("codex", "--color never", [{ name: "SHOP_REGION" }])).failure).toBeUndefined();
    k.machines.get("lab-b")!.broken = true;
    expect((await k.set("codex", "--color auto")).failure).toBe("Codex doesn't start here without them either: no such library");
    k.machines.get("lab-b")!.up = false;
    await k.set("codex", "", [{ name: "SHOP_REGION", sealed: k.sealed() }]).catch(() => {});
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  const rows = k.hub.db.conn.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%fts%'").all().map(({ name }) => k.hub.db.conn.query(`SELECT * FROM "${name}"`).all());
  for (const where of [k.said, k.heard, logged, rows]) expect(JSON.stringify(where)).not.toContain("marked-value");
  const audit = k.hub.db.conn.query<{ summary: string }, []>("SELECT summary FROM audit_log").all().map((r) => r.summary);
  // The two saves; the two that failed changed nothing, so they aren't there.
  expect(audit).toEqual(["Changed the flags and variables of Codex", "Changed the flags and variables of Codex"]);
});

test("a value no machine keeps is no save: what was there before goes on, and can still be changed", async () => {
  const k = rig();
  await k.set("codex", "--search", [{ name: "SHOP_REGION", sealed: k.sealed() }]);
  for (const m of k.machines.values()) m.keeps = () => false;
  const kept = await k.read();
  await expect(k.set("codex", "--color never", [{ name: "SHOP_REGION", sealed: k.sealed("marked-value-two") }])).rejects.toThrow("No machine kept the value of SHOP_REGION, so nothing was saved.");
  await expect(k.set("codex", "", [{ name: "OTHER", sealed: k.sealed() }])).rejects.toThrow("No machine kept the value of OTHER");
  expect(await k.read()).toEqual(kept);
  expect(values(k, "codex", "SHOP_REGION")).toEqual([SECRET, SECRET]);

  // One of three lands on neither: the new one beside it goes, and the changed one is known where it is.
  for (const m of k.machines.values()) m.keeps = (name) => name !== "OTHER";
  await expect(k.set("codex", "", [{ name: "NEW", sealed: k.sealed() }, { name: "SHOP_REGION", sealed: k.sealed("marked-value-two") }, { name: "OTHER", sealed: k.sealed() }])).rejects.toThrow("OTHER");
  expect(values(k, "codex", "NEW")).toEqual([undefined, undefined]);
  expect((await k.of("codex")).variables).toEqual([{ name: "SHOP_REGION" }]);
  expect(await k.session("lab-b")).toMatchObject({ flags: [["--search"]], variables: [["SHOP_REGION", "marked-value-two"]] });

  // One machine is enough; the other, which has an older value, forgets it.
  k.machines.get("lab-b")!.keeps = () => false;
  expect((await k.set("codex", "--color never", [{ name: "SHOP_REGION", sealed: k.sealed("marked-value-three") }])).next).toMatch(/lab-b: .*the disk is full/);
  expect(values(k, "codex", "SHOP_REGION")).toEqual(["marked-value-three", undefined]);
});

test("no machine online, or none that can: it says so and saves nothing", async () => {
  const k = rig();
  for (const m of k.machines.values()) m.can = false;
  await expect(k.set("codex", "--search")).rejects.toThrow("fleetd on lab-a is too old");
  for (const m of k.machines.values()) Object.assign(m, { can: true, up: false });
  await expect(k.set("codex", "--search")).rejects.toThrow("No machine is online to start Codex with them.");
  expect((await k.of("codex")).flags).toBe("");
});

test("a machine that was away gets them as it links and forgets what was removed; one that joins gets the values", async () => {
  const k = rig();
  const b = k.machines.get("lab-b")!;
  await k.set("codex", "--search", [{ name: "GONE", sealed: k.sealed("gone-value") }]);
  b.up = false;
  expect((await k.set("codex", "--color never", [{ name: "SHOP_REGION", sealed: k.sealed() }])).next).toContain("lab-b");
  expect((await k.of("codex")).variables).toEqual([{ name: "SHOP_REGION", missingOn: ["lab-b"] }]);
  b.up = true;
  await bring(k.hub, ["lab-b"]);
  await spread(k.hub);
  expect(values(k, "codex", "GONE")).toEqual([undefined, undefined]);
  expect(values(k, "codex", "SHOP_REGION")).toEqual([SECRET, SECRET]);
  k.join("lab-c");
  await bring(k.hub, agentMachines(k.hub));
  await spread(k.hub);
  expect((await k.of("codex")).variables).toEqual([{ name: "SHOP_REGION" }]);
  expect(await k.session("lab-c")).toMatchObject({ flags: [["--color", "never"]], variables: [["SHOP_REGION", SECRET]] });
  // A value a machine lost is brought to it again.
  await applyToolVariable(b.home, "codex", "SHOP_REGION", undefined, b.box);
  expect((await k.session("lab-b")).start!.missing).toEqual(["SHOP_REGION"]);
  await spread(k.hub);
  expect(values(k, "codex", "SHOP_REGION")).toEqual([SECRET, SECRET, SECRET]);
});

test("a flag an updated tool refuses is dropped: said once in the bot's chat, kept in Settings, gone when it works again", async () => {
  const k = rig();
  leads(k.hub).records.leadPut({ projectRef: PROJECT, threadId: "t-1", startedAt: "2026-11-08T10:00:00.000Z", sessionGeneration: 1, threadMachine: "lab-a" });
  const lines = () => k.heard.filter((e) => e.type === "chat.activity").map((e) => e.data);
  await k.set("codex", "--search --foo 3", [{ name: "SHOP_REGION", sealed: k.sealed() }]);
  await k.session("lab-a");
  expect((await k.of("codex")).dropped).toBeUndefined();
  expect(lines()).toEqual([]);

  // The tool as another version, which no longer takes --foo.
  for (const m of k.machines.values()) {
    m.bin = "/bin/sh";
    m.refuses.add("--foo");
  }
  expect(await k.session("lab-a")).toMatchObject({ flags: [["--search"]], variables: [["SHOP_REGION", SECRET]], start: { dropped: ["--foo"] } });
  expect((await k.of("codex")).dropped).toMatchObject([{ machineId: "lab-a", names: ["--foo"] }]);
  expect(lines()).toMatchObject([{ projectRef: PROJECT, tone: "warning", label: "Codex no longer takes --foo, so it starts without it. Change it in Settings › AI & models › Flags and variables." }]);
  await k.session("lab-a");
  await k.session("lab-b");
  expect((await k.of("codex")).dropped).toHaveLength(2);
  expect(lines()).toHaveLength(1);

  for (const m of k.machines.values()) {
    m.bin = "/bin/cat";
    m.refuses.clear();
  }
  await k.session("lab-a");
  expect((await k.of("codex")).dropped).toMatchObject([{ machineId: "lab-b" }]);
  // An older start told again, as after the hub's own restart, changes nothing.
  noteStart(k.hub, { machineId: "lab-a", threadId: "t-1" }, { tool: "codex", dropped: ["--foo"], missing: [], at: "2020-01-01T00:00:00.000Z" });
  expect((await k.of("codex")).dropped).toHaveLength(1);
  await k.set("codex", "--search", [{ name: "SHOP_REGION" }]);
  expect((await k.of("codex")).dropped).toBeUndefined();
  expect(toolOptions(k.hub).get("codex")!.starts).toEqual([]);
});
