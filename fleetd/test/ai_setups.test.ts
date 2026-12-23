// The recommended model setups (Settings › AI & models): which fit, what the preview says and what turning one on, off
// or over to another does to the picks, the switched-on models and the memory a lead starts with, for one person and
// for several, and that a line someone wrote never goes without their word.
import { afterEach, expect, test } from "bun:test";
import { Registry } from "../src/hub/api/registry.ts";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { leadWiring, type LaunchInput } from "../src/hub/leads/ports.ts";
import { renderLeadStart } from "../src/hub/leads/prompt.ts";
import { Memory, projectTarget, userTarget, youForLead, type Target } from "../src/hub/memory/index.ts";
import { listProjectMemoryChanges, listUserMemoryChanges } from "../src/hub/memory/changes_store.ts";
import { switches } from "../src/hub/projects/models.ts";
import { leadModels, picks } from "../src/hub/projects/picks.ts";
import { giveRules } from "../src/hub/projects/setups.ts";
import { PromptSet } from "../src/hub/prompts/set.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { AiCompany, AiSetupPreviewOutput, AiSetupsGetOutput, ProjectRef, ProjectSummary } from "../src/shared/contracts.ts";
import { fittingSetups, MODEL_SETUPS, setupModels, speaksOfModels } from "../src/shared/model_setups.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { node, settle } from "./project-kit.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

const OWN = { personId: "p-own", name: "Own" };
const OWNER = caller("admin", true, OWN);
const MEMBER = caller("operate", true, { personId: "p-mem", name: "Mem" });
const OTHER: ProjectRef = { machineId: PROJECT.machineId, projectId: "p2" };
const OPUS_HIGH = { model: "claude-opus-5-6", reasoning: "high" } as const;
const ASTRA_HIGH = { model: "gpt-6.3-astra", reasoning: "high" } as const;
const AUTO = { auto: true } as const;
const rulesOf = (id: string) => MODEL_SETUPS.find((s) => s.id === id)!.rules;

/** A hub with `companies` connected by workspace keys and, by default, one person: its owner. */
function hub(companies: readonly AiCompany[], people: "none" | "one" | "two" = "one") {
  const t = testHub();
  cleanups.push(t.done);
  if (people !== "none") t.hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-own', 'Own', 'owner', 0)");
  const join = () => void t.hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-mem', 'Mem', 'member', 0)");
  if (people === "two") join();
  const accounts = new ClaudeAccountStore(t.hub.db);
  const at = "2026-11-08T10:00:00.000Z";
  const key = { sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }], updatedAt: at, updatedBy: OWN, lastTest: { at, machineId: PROJECT.machineId, ok: true } };
  if (companies.includes("claude")) accounts.putHubApi({ ...key, auth: "api_key" } as unknown as Parameters<typeof accounts.putHubApi>[0]);
  if (companies.includes("openai")) accounts.putOpenaiKey(key);
  if (companies.includes("google")) accounts.putGeminiKey(key);
  const tools = new Registry();
  registerAll(tools);
  const call = async <T>(tool: string, input: unknown, who = OWNER): Promise<T> => {
    const out = await tools.call(t.hub, who, tool, input);
    if ("output" in out) return out.output as T;
    throw out.error.kind === "tool" ? out.error.error : new Error(`${out.error.kind}: ${"message" in out.error ? out.error.message : tool}`);
  };
  const memory = Memory.of(t.hub);
  const bot = (r: ProjectRef, title: string) => {
    store(t.hub).projectsUpsertMany(r.machineId, [{ ...store(t.hub).projectGet(PROJECT)!, ...r, title, workspaceRoot: `/srv/${r.projectId}` } as ProjectSummary]);
  };
  return {
    ...t,
    call,
    join,
    memory,
    bot,
    get: () => call<AiSetupsGetOutput>("ai_setups_get", {}),
    preview: (setup: string | null) => call<AiSetupPreviewOutput>("ai_setup_preview", { setup }),
    set: (setup: string | null, replace?: string[]) => call<AiSetupsGetOutput>("ai_setup_set", { setup, ...(replace ? { replace } : {}) }),
    lines: (x: Target) => memory.read(x).split("\n").filter((l) => l !== ""),
    pick: (part: "leads" | "agents") => picks(t.hub).get(undefined, part) ?? AUTO,
    /** What a lead of `r` starts with. */
    prompt: (r: ProjectRef = PROJECT) =>
      renderLeadStart(PromptSet.defaults(), r, "Shop", leadModels(t.hub, r), "", memory.injected(r, true, youForLead(t.hub.db)).text, "", undefined).system,
  };
}

const MINE = userTarget("p-own");
const SHOP = projectTarget(PROJECT);
const bullets = (rules: readonly string[]) => rules.map((r) => `- ${r}`);

test.each([
  [["claude"], ["claude"]],
  [["openai"], ["openai"]],
  [["claude", "openai"], ["claude-openai", "claude", "openai"]],
  [["claude", "google"], ["claude-google"]],
  [["openai", "google"], ["openai-google"]],
  [["claude", "openai", "google"], ["claude-openai-google", "claude-google", "openai-google"]],
  [["google"], []],
  [[], []],
] as [AiCompany[], string[]][])("with %p connected the setups offered are %p", async (companies, ids) => {
  const t = hub(companies);
  // A machine that said its own Claude login is out: without a key or plan, Claude isn't connected.
  executors(t.hub).rememberRunner(PROJECT.machineId, { runner: "claude", login: "logged_out", supported: "test", versionOk: true, conformanceOk: true });
  const out = await t.get();
  expect(out.setups.map((s) => s.id)).toEqual(ids);
  expect(out).toMatchObject({ canEdit: true });
  expect(out.on).toBeUndefined();
});

test("a workspace where nothing says Claude is there is offered nothing, a machine signed in to Claude is enough", async () => {
  const t = hub([]);
  expect((await t.get()).setups).toEqual([]);
  t.hub.db.conn.run(`INSERT OR IGNORE INTO machines (machine_id, data) VALUES ('${PROJECT.machineId}', '{}')`);
  // One whose Claude couldn't be asked says nothing of a sign-in.
  executors(t.hub).rememberRunner(PROJECT.machineId, { runner: "claude", login: "unknown", supported: "test", versionOk: true, conformanceOk: false, problem: "initialize failed" });
  expect((await t.get()).setups).toEqual([]);
  await expect(t.set("claude")).rejects.toThrow("doesn't fit the providers");
  expect(t.pick("leads")).toEqual(AUTO);
  executors(t.hub).rememberRunner(PROJECT.machineId, { runner: "claude", login: "logged_in", supported: "test", versionOk: true, conformanceOk: true });
  expect((await t.get()).setups.map((s) => s.id)).toEqual(["claude"]);
});

test("a setup whose model isn't listed isn't offered", () => {
  expect(fittingSetups(["claude", "openai"], (m) => m !== "gpt-6.3-astra").map((s) => s.id)).toEqual(["claude"]);
});

test("every rule is one line that names its models, fits a memory line and reads as a line about models", () => {
  for (const s of MODEL_SETUPS) {
    expect(s.rules.length).toBeGreaterThan(0);
    for (const r of s.rules) {
      expect(r).not.toContain("\n");
      expect(r.length).toBeLessThan(260);
      expect(speaksOfModels(r)).toBe(true);
    }
    expect(setupModels(s)[0]).toBe(s.lead);
  }
});

test("one person: turning it on pins Leads, switches its models on, leaves Agents on Auto and a lead starts with its rules", async () => {
  const t = hub(["claude", "openai"]);
  switches(t.hub).set("gpt-6.3-astra", false);
  t.memory.set(MINE, "- Short replies\n");
  await t.call("ai_picks_set", { part: "agents", pick: { model: "claude-opus-5-5", reasoning: "max" } });

  const before = await t.preview("claude-openai");
  expect(before).toMatchObject({
    leads: { from: "Auto", to: "Opus 5.6, high" },
    agents: { from: "Opus 5.5, max", to: "Auto" },
    switchedOn: [{ model: "gpt-6.3-astra", company: "openai" }],
    adds: [{ where: "your memory", lines: rulesOf("claude-openai") }],
    removes: [],
    conflicts: [],
    ownPicks: [],
  });
  // Looking changed nothing.
  expect(t.pick("leads")).toEqual(AUTO);
  expect(t.memory.read(MINE)).toBe("- Short replies\n");
  expect((await t.get()).on).toBeUndefined();

  const on = await t.set("claude-openai");
  expect(on.on).toMatchObject({ setup: { id: "claude-openai" }, drift: [] });
  expect(t.pick("leads")).toEqual(OPUS_HIGH);
  expect(t.pick("agents")).toEqual(AUTO);
  expect(leadModels(t.hub, PROJECT)).toContain("`gpt-6.3-astra`");
  expect(t.lines(MINE)).toEqual(["- Short replies", ...bullets(rulesOf("claude-openai"))]);
  expect(t.memory.read(SHOP)).toBe("");
  for (const r of rulesOf("claude-openai")) expect(t.prompt()).toContain(r);
  // Each is a normal entry with its own Undo in Recent changes.
  const changes = listUserMemoryChanges(t.hub.db, "p-own");
  expect(changes.map((c) => c.remembered?.text).sort()).toEqual([...rulesOf("claude-openai")].sort());
  await t.call("memory_undo", { projectRef: PROJECT, messageId: changes[0]!.messageId });
  expect(t.lines(MINE)).toHaveLength(3);

  // Off gives the picks back too, the Agents pick it had put on Auto included.
  const off = await t.preview(null);
  expect(off).toMatchObject({ leads: { from: "Opus 5.6, high", to: "Auto" }, agents: { from: "Auto", to: "Opus 5.5, max" }, adds: [], conflicts: [] });
  expect(off.setup).toBeUndefined();
  expect((await t.set(null)).on).toBeUndefined();
  expect(t.pick("leads")).toEqual(AUTO);
  expect(t.pick("agents")).toEqual({ model: "claude-opus-5-5", reasoning: "max" });
  expect(t.memory.read(MINE)).toBe("- Short replies\n");
  await expect(t.set(null)).rejects.toThrow("No recommended setup is on");
});

test("several people: every bot's memory gets the rules, nobody's own, and off takes them out of each", async () => {
  const t = hub(["claude"], "two");
  t.bot(OTHER, "Blog");
  t.memory.set(MINE, "- Never use Opus\n");
  const before = await t.preview("claude");
  expect(before).toMatchObject({ adds: [{ where: "each bot's memory", lines: rulesOf("claude") }], conflicts: [] });
  await t.set("claude");
  for (const r of [PROJECT, OTHER]) {
    expect(t.lines(projectTarget(r))).toEqual(bullets(rulesOf("claude")));
    for (const rule of rulesOf("claude")) expect(t.prompt(r)).toContain(rule);
  }
  expect(t.memory.read(MINE)).toBe("- Never use Opus\n");
  expect(listProjectMemoryChanges(t.hub.db, PROJECT, "p-own")).toHaveLength(3);
  await t.set(null);
  expect([SHOP, projectTarget(OTHER)].map((x) => t.memory.read(x))).toEqual(["", ""]);
});

test("with no people nobody may turn one on, as for every pick; the setups still show", async () => {
  const t = hub(["claude"], "none");
  expect(await t.get()).toMatchObject({ canEdit: false, setups: [{ id: "claude" }] });
  await expect(t.set("claude")).rejects.toThrow("Only the workspace's owners and admins");
});

test("a bot made while a setup is on starts with its rules, once", async () => {
  const t = hub(["claude"], "two");
  await t.set("claude");
  const machine = await node(t, ["repos", "folder_make", "launch_ahead", "project_env_copy"], () => undefined);
  machine.made.set("/work/blog", true);
  const launches: LaunchInput[] = [];
  leadWiring(t.hub).ports.launch = async (_machine, input) => {
    launches.push(input);
    return `lead-${input.projectId}`;
  };
  const { projectId } = await t.call<{ projectId: string }>("project_add", { machineId: "devbox", path: "/work/blog" });
  await settle();
  const blog = projectTarget({ machineId: "devbox", projectId });
  expect(t.lines(blog)).toEqual(bullets(rulesOf("claude")));
  for (const rule of rulesOf("claude")) expect(launches[0]?.systemPrompt).toContain(rule);
  // A rule taken out there by hand stays out.
  t.memory.set(blog, `- ${rulesOf("claude")[0]}\n`);
  giveRules(t.hub, { machineId: "devbox", projectId });
  expect(t.lines(blog)).toHaveLength(1);
});

test("one person's rules reach the bots when a second person joins, and off takes out both", async () => {
  const t = hub(["claude"]);
  await t.set("claude");
  t.join();
  expect((await t.get()).on?.drift).toEqual(["Shop doesn't have its rules yet"]);
  giveRules(t.hub, PROJECT);
  expect((await t.get()).on?.drift).toEqual([]);
  for (const rule of rulesOf("claude")) expect(t.prompt()).toContain(rule);
  await t.set(null);
  expect([MINE, SHOP].map((x) => t.memory.read(x))).toEqual(["", ""]);
});

test("lines already about models show word for word with where they are; only those named are taken out, and off puts them back", async () => {
  const t = hub(["claude", "openai"]);
  t.bot(OTHER, "Blog");
  t.memory.set(MINE, "- Use Sonnet 5.5 for everything small\n- Short replies\n- Never use Grok 4.7\n");
  t.memory.set(SHOP, "- Reviews run on opus at max\n- Deploys go out on Friday\n");
  t.memory.set(projectTarget(OTHER), "- Reviews run on opus at max\n");
  t.memory.set(userTarget("p-own", "reviews"), "- Reviewers think at xhigh effort\n");
  const { conflicts } = await t.preview("claude-openai");
  expect(conflicts.map(({ text, where }) => ({ text, where }))).toEqual([
    { text: "Use Sonnet 5.5 for everything small", where: ["Your memory"] },
    { text: "Never use Grok 4.7", where: ["Your memory"] },
    { text: "Reviewers think at xhigh effort", where: ["Your memory, reviews"] },
    { text: "Reviews run on opus at max", where: ["Blog", "Shop"] },
  ]);
  const id = (text: string) => conflicts.find((c) => c.text.startsWith(text))!.id;

  // A line that turned up somewhere since is one the person hasn't seen: nothing changes.
  const blog = t.memory.read(projectTarget(OTHER));
  t.memory.set(projectTarget(OTHER), "");
  await expect(t.set("claude-openai", [id("Reviews")])).rejects.toThrow("Memory changed since you looked");
  expect(t.pick("leads")).toEqual(AUTO);
  t.memory.set(projectTarget(OTHER), blog);

  await t.set("claude-openai", [id("Use Sonnet"), id("Reviews"), id("Reviewers")]);
  expect(t.lines(MINE).slice(0, 2)).toEqual(["- Short replies", "- Never use Grok 4.7"]);
  expect(t.memory.read(MINE)).not.toContain("reviews.md");
  expect(t.memory.read(SHOP)).toBe("- Deploys go out on Friday\n");
  expect(t.memory.read(projectTarget(OTHER))).toBe("");

  const off = await t.preview(null);
  // Each goes back where it was, and says so.
  expect(off.adds).toEqual([
    { where: "your memory", lines: ["Use Sonnet 5.5 for everything small", "Reviewers think at xhigh effort"] },
    { where: "each bot's memory", lines: ["Reviews run on opus at max"] },
  ]);
  await t.set(null);
  expect(t.lines(MINE).filter((l) => !l.includes(".md)")).toSorted()).toEqual(["- Never use Grok 4.7", "- Short replies", "- Use Sonnet 5.5 for everything small"]);
  expect(t.memory.read(userTarget("p-own", "reviews"))).toBe("- Reviewers think at xhigh effort\n");
  expect(t.lines(SHOP)).toContain("- Reviews run on opus at max");
});

test("short assignments to a model are offered to keep or replace before a setup says otherwise", async () => {
  const t = hub(["claude"]);
  const lines = ["Small, clear changes: Haiku.", "Haiku handles small changes.", "Risky PRs: Fable.", "never use neon for reviews.", "opus 5.6 is banned.", "No Opus 5.6.", "Reviewers on low."];
  t.memory.set(MINE, `- Short replies\n${lines.map((l) => `- ${l}\n`).join("")}`);
  expect((await t.preview("claude")).conflicts.map((c) => c.text)).toEqual(lines);
});

test("a bot's line goes back to that bot, and says so, in a one-person workspace", async () => {
  const t = hub(["claude"]);
  t.bot(OTHER, "Blog");
  t.memory.set(SHOP, "- Use Sonnet for reviews.\n");
  await t.set("claude", (await t.preview("claude")).conflicts.map((c) => c.id));
  expect((await t.preview(null)).adds).toEqual([{ where: "Shop's memory", lines: ["Use Sonnet for reviews."] }]);
  await t.set(null);
  expect(t.lines(SHOP)).toEqual(["- Use Sonnet for reviews."]);
});

test("what goes back to another person's own memory is counted, never shown, to a second admin", async () => {
  const t = hub(["claude"]);
  t.memory.set(MINE, "- Use Sonnet for my secret project.\n");
  await t.set("claude", (await t.preview("claude")).conflicts.map((c) => c.id));
  t.hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-adm', 'Adm', 'admin', 0)");
  giveRules(t.hub, PROJECT);
  const admin = caller("admin", true, { personId: "p-adm", name: "Adm" });
  const seen = await t.call<AiSetupPreviewOutput>("ai_setup_preview", { setup: null }, admin);
  expect(JSON.stringify(seen)).not.toContain("secret project");
  expect(seen.adds).toEqual([{ where: "another person's memory", lines: [], hidden: 1 }]);
  expect(seen.removes).toEqual([{ where: "each bot's memory", lines: [...rulesOf("claude")] }, { where: "another person's memory", lines: [], hidden: 3 }]);
  // Its owner reads it as theirs.
  expect((await t.preview(null)).adds).toEqual([{ where: "your memory", lines: ["Use Sonnet for my secret project."] }]);
  await t.call("ai_setup_set", { setup: null }, admin);
  expect(t.lines(MINE)).toEqual(["- Use Sonnet for my secret project."]);
});

test("a setup switched while one person was left reaches the bots once a second joins again", async () => {
  const t = hub(["claude", "openai"], "two");
  await t.set("claude");
  t.hub.db.conn.run("UPDATE people SET removed_ms = 1 WHERE person_id = 'p-mem'");
  await t.set("openai");
  expect(t.lines(MINE)).toEqual(bullets(rulesOf("openai")));
  expect(t.memory.read(SHOP)).toBe("");
  t.hub.db.conn.run("UPDATE people SET removed_ms = NULL WHERE person_id = 'p-mem'");
  expect((await t.get()).on?.drift).toEqual(["Shop doesn't have its rules yet"]);
  giveRules(t.hub, PROJECT);
  expect(t.lines(SHOP)).toEqual(bullets(rulesOf("openai")));
  for (const rule of rulesOf("openai")) expect(t.prompt()).toContain(rule);
  expect((await t.get()).on?.drift).toEqual([]);
});

test("a setup kept with its keys in another order reads the same, as Postgres hands it back", async () => {
  const t = hub(["claude", "openai"]);
  await t.set("claude-openai");
  const turned = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(turned) : typeof x === "object" && x !== null ? Object.fromEntries(Object.entries(x).reverse().map(([k, v]) => [k, turned(v)])) : x;
  const { data } = t.hub.db.conn.query<{ data: string }, []>("SELECT data FROM model_setup").get()!;
  t.hub.db.conn.query("UPDATE model_setup SET data = ?").run(JSON.stringify(turned(JSON.parse(data))));
  const { on } = await t.get();
  expect(on?.drift).toEqual([]);
  expect(on?.newer).toBeUndefined();
});

test("a bot that isn't listed gets the rules beside what its memory says", async () => {
  const t = hub(["claude"], "two");
  await t.set("claude");
  t.memory.set(projectTarget(OTHER), "- Deploys go out on Friday\n");
  giveRules(t.hub, OTHER);
  expect(t.lines(projectTarget(OTHER))).toEqual(["- Deploys go out on Friday", ...bullets(rulesOf("claude"))]);
});

test("a rule edited since stays when it goes off, as does one the person had written before", async () => {
  const t = hub(["claude"]);
  const [agents, normal, risky] = rulesOf("claude") as [string, string, string];
  t.memory.set(MINE, `- ${normal}\n`);
  expect(await t.preview("claude")).toMatchObject({ adds: [{ where: "your memory", lines: [agents, risky] }], conflicts: [] });
  await t.set("claude");
  t.memory.set(MINE, t.memory.read(MINE).replace(agents, "Agents run on Opus 5.6, always at max."));
  expect((await t.preview(null)).removes).toEqual([{ where: "your memory", lines: [risky] }]);
  await t.set(null);
  expect(t.lines(MINE)).toEqual([`- ${normal}`, "- Agents run on Opus 5.6, always at max."]);
});

test("picking another swaps the rules and keeps the picks from before the first", async () => {
  const t = hub(["claude", "openai"]);
  await t.call("ai_picks_set", { part: "leads", pick: { model: "claude-opus-5-5", reasoning: "max" } });
  await t.set("claude-openai");
  const next = await t.preview("openai");
  expect(next).toMatchObject({ leads: { from: "Opus 5.6, high", to: "GPT-6.3 Astra, high" }, adds: [{ where: "your memory", lines: rulesOf("openai") }], removes: [{ where: "your memory", lines: rulesOf("claude-openai") }], conflicts: [] });
  await t.set("openai");
  expect(t.pick("leads")).toEqual(ASTRA_HIGH);
  expect(t.lines(MINE)).toEqual(bullets(rulesOf("openai")));
  await t.set(null);
  expect(t.pick("leads")).toEqual({ model: "claude-opus-5-5", reasoning: "max" });
  expect(t.memory.read(MINE)).toBe("");
});

test("a Leads pick changed by hand says so and is never moved: off leaves it, on again pins it", async () => {
  const t = hub(["claude"]);
  await t.set("claude");
  await t.call("ai_picks_set", { part: "leads", pick: { model: "claude-opus-5-5", reasoning: "high" } });
  await t.call("ai_picks_set", { part: "agents", pick: OPUS_HIGH });
  await t.call("ai_model_set", { model: "claude-opus-5-6", enabled: false });
  expect((await t.get()).on?.drift).toEqual(["Leads now run on Opus 5.5, high", "Agents are pinned to Opus 5.6, high", "Opus 5.6 is switched off"]);
  expect((await t.preview("claude")).leads).toEqual({ from: "Opus 5.5, high", to: "Opus 5.6, high" });
  expect((await t.preview(null)).leads).toBeUndefined();
  await t.set(null);
  expect(t.pick("leads")).toEqual({ model: "claude-opus-5-5", reasoning: "high" });
});

test("a provider disconnected later shows as what no longer matches, and the setup stays to be turned off", async () => {
  const t = hub(["claude", "openai"]);
  await t.set("claude-openai");
  new ClaudeAccountStore(t.hub.db).removeOpenaiKey();
  const out = await t.get();
  expect(out.setups.map((s) => s.id)).toEqual(["claude"]);
  expect(out.on?.drift).toEqual(["OpenAI isn't connected"]);
  await t.set(null);
});

test("with every provider disconnected the setup that is on says so in one line and can still be turned off", async () => {
  const t = hub(["claude", "openai", "google"]);
  t.hub.db.conn.run(`INSERT OR IGNORE INTO machines (machine_id, data) VALUES ('${PROJECT.machineId}', '{}')`);
  executors(t.hub).rememberRunner(PROJECT.machineId, { runner: "claude", login: "logged_out", supported: "test", versionOk: true, conformanceOk: true });
  await t.set("claude-openai-google");
  const accounts = new ClaudeAccountStore(t.hub.db);
  accounts.removeHubApi();
  accounts.removeOpenaiKey();
  accounts.removeGeminiKey();
  const out = await t.get();
  expect(out.setups).toEqual([]);
  expect(out.on?.drift).toEqual(["Claude, OpenAI and Google aren't connected"]);
  await t.set(null);
  expect((await t.get()).on).toBeUndefined();
});

test("a memory with no room says which, and nothing changes", async () => {
  const t = hub(["claude"], "two");
  t.memory.set(SHOP, `- ${"x".repeat(t.memory.cap(SHOP) - 10)}\n`);
  expect((await t.preview("claude")).full).toMatch(/^Shop has no room for these rules: it would be [\d,]+ characters, and its limit is [\d,]+\./);
  await expect(t.set("claude")).rejects.toThrow("Shop has no room");
  expect(t.pick("leads")).toEqual(AUTO);
  expect((await t.get()).on).toBeUndefined();
});

test("a member sees which one is on and changes nothing; a bot's own picks are named", async () => {
  const t = hub(["claude"], "two");
  await t.call("ai_picks_set", { ...PROJECT, part: "leads", pick: { model: "claude-opus-5-5", reasoning: "high" } });
  expect((await t.preview("claude")).ownPicks).toEqual([{ bot: "Shop", parts: ["leads"] }]);
  await t.set("claude");
  expect(await t.call("ai_setups_get", {}, MEMBER)).toMatchObject({ canEdit: false, on: { setup: { id: "claude" } } });
  await expect(t.call("ai_setup_set", { setup: null }, MEMBER)).rejects.toThrow("Only the workspace's owners and admins");
  await expect(t.call("ai_setup_preview", { setup: "claude" }, MEMBER)).rejects.toThrow("Only the workspace's owners and admins");
  await expect(t.set("claude-openai")).rejects.toThrow("doesn't fit the providers");
});

test("a line is about models when it names one or says at which level work runs", () => {
  for (const yes of [
    "Use Sonnet 5.6 for everything small.",
    "Never Grok 4.7 for real work",
    "Reviews at high effort",
    "use claude-opus-5-5",
    "No Opus 5.6.",
    "Haiku for small changes, Sonnet for everything else.",
    "Assign all PRs to GPT-6.3 Astra.",
    "Reviewers on low.",
    "No Gemini.",
    "haiku for small stuff",
    "opus 5.6 is banned.",
    "opus is banned",
    "gpt 6.3 astra writes the code",
    "never use neon for reviews.",
    "use sol for all agents.",
    "neon is banned",
    "Risky PRs: Neon.",
    "Small, clear changes: haiku.",
    "Haiku everywhere",
    "don't pick gemini",
    "Agents: medium for small, high for hard work",
    "High for reviews, medium for agents",
  ]) expect(speaksOfModels(yes)).toBe(true);
  for (const no of ["The Gemini relay port is 8080", "The panel flashes as neon signs do", "Close the release notes with a haiku", "Deploy after sunset, high tides", "Reviews go to codex", "Work on high priority bugs first", "Reviews of high-risk changes wait for Sam", "Never start more than max 3 agents"]) expect(speaksOfModels(no)).toBe(false);
});
