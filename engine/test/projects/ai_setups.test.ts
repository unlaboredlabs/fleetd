// The recommended model setups (Settings › AI & models) on two instances: which fit, what the preview says and what
// turning one on, off or over to another does to the picks, the switched-on models and the memory a lead starts with,
// for one person and for several; the same cases and words as fleetd's own test/ai_setups.test.ts. And what only the
// service has: another team's setup, two changes at once, a machine move, a bot's erase and the team's deletion.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { AiCompany, AiPicksGetOutput, AiSetupPreviewOutput, AiSetupsGetOutput, LeadStartOutput, MemoryGetOutput, ProjectAddOutput } from "fleetd/contracts";
import { MODEL_SETUPS } from "fleetd/shared/model_setups";
import { CAP_AGENTS_MAC, CAP_FOLDER_MAKE, CAP_LAUNCH_AHEAD, CAP_REPOS } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { SessionCall } from "fleetd/shared/sessions";
import { Memory } from "../../src/artifacts/memory.ts";
import type { Instance } from "../../src/instance.ts";
import { type LaunchInput, ports, STARTS } from "../../src/leads/ports.ts";
import { moveBots } from "../../src/machines/move.ts";
import { erase } from "../../src/projects/erase.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import { lockSettings } from "../../src/projects/picks.ts";
import { giveRules } from "../../src/projects/setups.ts";
import { repos } from "../../src/projects/store.ts";
import { byBot, viewing } from "../../src/viewer.ts";
import { instance, key, mcpClient, project, type TestDb, team, startPair, beatAll, limitBot, stopCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, online, session, snapshot } from "../tasks/machine.ts";

type Refused = { refused?: { code: string; message: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

const M = "devbox";
const SHOP = { machineId: M, projectId: "shop" };
const BLOG = { machineId: M, projectId: "blog" };
const OPUS_HIGH = { model: "claude-opus-5-6", reasoning: "high" } as const;
const OPUS_OLD = { model: "claude-opus-5-5", reasoning: "max" } as const;
const ASTRA_HIGH = { model: "gpt-6.3-astra", reasoning: "high" } as const;
const AUTO = { auto: true } as const;
const rulesOf = (id: string) => MODEL_SETUPS.find((s) => s.id === id)!.rules;
const bullets = (rules: readonly string[]) => rules.map((r) => `- ${r}`);
const ADMINS = "Only the workspace's owners and admins";

let db: TestDb;
let one: Instance;
let two: Instance;
const linked: TestTeam[] = [];
const launched: { team: string; input: LaunchInput }[] = [];

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => beatAll(one, two));
afterAll(async () => {
  await Promise.all(linked.map((t) => t.stop()));
  await stopCluster(db, one, two);
});

/** Records each lead's launch instead of making it, while `run` runs. */
async function recording(run: () => Promise<unknown>): Promise<void> {
  const before = [one, two].map((i) => ports(i.service).starts);
  for (const i of [one, two]) {
    ports(i.service).starts = {
      ...STARTS,
      launch: async (_service, teamId, _machineId, input) => {
        launched.push({ team: teamId, input });
        return `th-${launched.length}`;
      },
    };
  }
  try {
    await run();
  } finally {
    [one, two].forEach((i, n) => (ports(i.service).starts = before[n]!));
  }
}

/** Runs `then` once the next change of the setup holds its memories' locks, before it goes on. */
function onceLocked(then: () => Promise<unknown>): void {
  const lockAll = Memory.prototype.lockAll;
  Memory.prototype.lockAll = async function (memories) {
    Memory.prototype.lockAll = lockAll;
    await this.lockAll(memories);
    await then();
  };
}

let teams = 0;

/**
 * A team with the bot Shop on `devbox`, whose Claude login is out, `companies` connected by workspace keys and, by
 * default, one person: its owner, on both instances in turn.
 */
async function a(companies: readonly AiCompany[], people: "none" | "one" | "two" = "one", made?: { id: string; name: string }) {
  const name = made?.name ?? `setups-${++teams}`;
  const id = made?.id ?? (await team(db, name));
  const join = async () => void (await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${id}, 'p-mem', 'Mem', 'member', 1)`);
  if (people !== "none") await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${id}, 'p-own', 'Own', 'owner', 0)`;
  if (people === "two") await join();
  const bot = async (r: { machineId: string; projectId: string }, title: string) => {
    await project(db, id, r.machineId, r.projectId);
    await db.admin`update projects set data = ${{ ...r, title, workspaceRoot: `/work/${r.projectId}`, kind: "project", repos: [] }}::jsonb
      where team_id = ${id} and machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  };
  const says = (runner: object) =>
    db.admin`insert into machine_links (team_id, machine_id, link_id, seen_ms, runner) values (${id}, ${M}, 1, 0, ${runner}::jsonb)
      on conflict (team_id, machine_id) do update set runner = excluded.runner`;
  if (made === undefined) {
    await bot(SHOP, "Shop");
    await says({ cause: "claude_login" });
  }
  const at = { sealedOn: [{ machineId: RUNNER_ID, fingerprint: "ab12cd34" }], updatedAt: new Date(NOW).toISOString() };
  for (const [company, account] of [["claude", "api"], ["openai", "openai"], ["google", "gemini"]] as const) {
    if (companies.includes(company)) await db.admin`insert into claude_accounts (team_id, account, data) values (${id}, ${account}, ${at}::jsonb)`;
  }
  const secret = await key(db, id, "desk", { role: "admin", human: true, ...(people === "none" ? {} : { person: "p-own" }) });
  const [first, second] = [await mcpClient([one.httpPort], name, secret), await mcpClient([two.httpPort], name, secret)];
  const ok = async <T>(tool: string, input: unknown, via: Client = first): Promise<T> => {
    const out = await via.call<T & Refused>(tool, input as Record<string, unknown>);
    if (out.refused !== undefined) throw new Error(`${out.refused.code}: ${out.refused.message}`);
    return out;
  };
  const read = async (who: { machineId?: string; projectId?: string; person?: string }, file: string) =>
    (
      await db.admin<{ text: string }[]>`select text from memory_files
        where team_id = ${id} and machine_id = ${who.machineId ?? ""} and project_id = ${who.projectId ?? ""} and person_id = ${who.person ?? ""} and name = ${file}`
    )[0]?.text ?? "";
  const shown = (text: string) => text.split("\n").filter((l) => l !== "");
  return {
    id,
    name,
    first,
    second,
    ok,
    join,
    bot,
    says,
    member: async () => await mcpClient([two.httpPort], name, await key(db, id, "phone", { role: "operate", human: true, person: "p-mem" })),
    get: (via: Client = first) => ok<AiSetupsGetOutput>("ai_setups_get", {}, via),
    preview: (setup: string | null) => ok<AiSetupPreviewOutput>("ai_setup_preview", { setup }, second),
    set: (setup: string | null, replace?: string[], via: Client = first) => ok<AiSetupsGetOutput>("ai_setup_set", { setup, ...(replace ? { replace } : {}) }, via),
    mine: (topic?: string) => read({ person: "p-own" }, topic === undefined ? "user.md" : `topics/${topic}.md`),
    of: (r: { machineId: string; projectId: string }) => read(r, "MEMORY.md"),
    myLines: async () => shown(await read({ person: "p-own" }, "user.md")),
    lines: async (r: { machineId: string; projectId: string }) => shown(await read(r, "MEMORY.md")),
    writeMine: (text: string, topic?: string) => ok("memory_set", { scope: "user", text, ...(topic === undefined ? {} : { topic }) }),
    write: (r: { machineId: string; projectId: string }, text: string) => ok("memory_set", { scope: "project", projectRef: r, text }),
    pick: async (part: "leads" | "agents") => (await ok<AiPicksGetOutput>("ai_picks_get", {}, second))[part],
    stored: async () => (await db.admin<{ data: { given: { target: unknown }[] } }[]>`select data from model_setup where team_id = ${id}`)[0]?.data,
    /** Starts `r`'s lead, and gives the system prompt its session was launched with. */
    prompt: async (r: { machineId: string; projectId: string } = SHOP) => {
      const from = launched.length;
      // The logged-out machine would refuse it, and the launch is recorded, not made.
      await db.admin`delete from machine_links where team_id = ${id}`;
      await db.admin`delete from leads where team_id = ${id} and project_id = ${r.projectId}`;
      await recording(async () => {
        const out = await ok<LeadStartOutput>("lead_start", r, second);
        expect(out.threadId).toBeDefined();
      });
      return launched.slice(from).find((l) => l.team === id && l.input.projectId === r.projectId)?.input.systemPrompt ?? "";
    },
    changes: async () =>
      (await db.admin<{ message_id: string; text: string; project_id: string }[]>`
        select message_id, data #>> '{remembered,text}' as text, project_id from memory_changes where team_id = ${id} order by message_id`),
  };
}

test.each([
  [["claude"], ["claude"]],
  [["openai"], ["openai"]],
  [["claude", "openai"], ["claude-openai", "claude", "openai"]],
  [["claude", "google"], ["claude-google"]],
  [["openai", "google"], ["openai-google"]],
  [["claude", "openai", "google"], ["claude-openai-google", "claude-google", "openai-google"]],
  [["google"], []],
  [[], []],
] as [AiCompany[], string[]][])("with %p connected the setups offered are %p, and each previews, goes on and comes off", async (companies, ids) => {
  const t = await a(companies);
  const out = await t.get();
  expect(out.setups.map((s) => s.id)).toEqual(ids);
  expect(out).toMatchObject({ canEdit: true });
  expect(out.on).toBeUndefined();
  for (const id of ids) {
    expect((await t.preview(id)).setup?.id).toBe(id);
    expect((await t.set(id)).on).toMatchObject({ setup: { id }, drift: [] });
  }
  if (ids.length === 0) await expect(t.set("claude")).rejects.toThrow("doesn't fit the providers");
  else expect((await t.set(null)).on).toBeUndefined();
  expect([await t.pick("leads"), await t.mine()]).toEqual([AUTO, ""]);
});

test("a workspace where nothing says Claude is there is offered nothing, a machine signed in to Claude is enough", async () => {
  const t = await a([]);
  await db.admin`delete from machine_links where team_id = ${t.id}`;
  expect((await t.get()).setups).toEqual([]);
  // One whose Claude couldn't be asked, or on a Mac that runs none, says nothing of a sign-in.
  await t.says({ problem: "initialize failed" });
  expect((await t.get()).setups).toEqual([]);
  await expect(t.set("claude")).rejects.toThrow("doesn't fit the providers");
  await t.says({});
  await db.admin`update machine_links set capabilities = ${[CAP_AGENTS_MAC]}::jsonb where team_id = ${t.id}`;
  expect((await t.get()).setups).toEqual([]);
  await db.admin`update machine_links set capabilities = '[]' where team_id = ${t.id}`;
  expect((await t.get()).setups.map((s) => s.id)).toEqual(["claude"]);
});

test("one person: turning it on pins Leads, switches its models on, leaves Agents on Auto and a lead starts with its rules", async () => {
  const t = await a(["claude", "openai"]);
  await t.ok("ai_model_set", { model: "gpt-6.3-astra", enabled: false });
  await t.writeMine("- Short replies\n");
  await t.ok("ai_picks_set", { part: "agents", pick: OPUS_OLD });

  expect(await t.preview("claude-openai")).toMatchObject({
    leads: { from: "Auto", to: "Opus 5.6, high" },
    agents: { from: "Opus 5.5, max", to: "Auto" },
    switchedOn: [{ model: "gpt-6.3-astra", company: "openai" }],
    adds: [{ where: "your memory", lines: rulesOf("claude-openai") }],
    removes: [],
    conflicts: [],
    ownPicks: [],
  });
  // Looking changed nothing.
  expect([await t.pick("leads"), await t.mine(), (await t.get()).on]).toEqual([AUTO, "- Short replies\n", undefined]);

  const on = await t.set("claude-openai");
  expect(on.on).toMatchObject({ setup: { id: "claude-openai" }, drift: [] });
  // Its words are the ones fleetd recommends now, whatever order the row gives them back in.
  expect(on.on?.newer).toBeUndefined();
  // On the other instance too.
  expect(await t.get(t.second)).toEqual(on);
  expect([await t.pick("leads"), await t.pick("agents")]).toEqual([OPUS_HIGH, AUTO]);
  expect(await t.myLines()).toEqual(["- Short replies", ...bullets(rulesOf("claude-openai"))]);
  expect(await t.of(SHOP)).toBe("");
  const prompt = await t.prompt();
  expect(prompt).toContain("`gpt-6.3-astra`");
  for (const r of rulesOf("claude-openai")) expect(prompt).toContain(r);
  // The workspace's log says it once, as the person's.
  expect(await db.admin`select actor_name, summary from audit_log where team_id = ${t.id} and summary like '%recommended setup%'`).toEqual([
    { actor_name: "Own", summary: "Turned on the recommended setup claude-openai" },
  ]);
  // Each is a normal entry with its own Undo in Recent changes.
  const changes = await t.changes();
  expect(changes.map((c) => c.text).sort()).toEqual([...rulesOf("claude-openai")].sort());
  const recent = (await t.ok<MemoryGetOutput>("memory_get", {})).changes ?? [];
  expect(recent.map((c) => c.messageId).sort()).toEqual(changes.map((c) => c.message_id).sort());
  await t.ok("memory_undo", { projectRef: recent[0]!.projectRef, messageId: recent[0]!.messageId });
  expect(await t.myLines()).toHaveLength(3);

  // Off gives the picks back too, the Agents pick it had put on Auto included.
  const off = await t.preview(null);
  expect(off).toMatchObject({ leads: { from: "Opus 5.6, high", to: "Auto" }, agents: { from: "Auto", to: "Opus 5.5, max" }, adds: [], conflicts: [] });
  expect(off.setup).toBeUndefined();
  expect((await t.set(null, undefined, t.second)).on).toBeUndefined();
  expect([await t.pick("leads"), await t.pick("agents")]).toEqual([AUTO, OPUS_OLD]);
  expect(await t.mine()).toBe("- Short replies\n");
  await expect(t.set(null)).rejects.toThrow("No recommended setup is on");
});

test("several people: every bot's memory gets the rules, nobody's own, and off takes them out of each", async () => {
  const t = await a(["claude"], "two");
  await t.bot(BLOG, "Blog");
  await t.writeMine("- Never use Opus\n");
  expect(await t.preview("claude")).toMatchObject({ adds: [{ where: "each bot's memory", lines: rulesOf("claude") }], conflicts: [] });
  await t.set("claude");
  for (const r of [SHOP, BLOG]) {
    expect(await t.lines(r)).toEqual(bullets(rulesOf("claude")));
    const prompt = await t.prompt(r);
    for (const rule of rulesOf("claude")) expect(prompt).toContain(rule);
  }
  expect(await t.mine()).toBe("- Never use Opus\n");
  expect((await t.changes()).filter((c) => c.project_id === "shop")).toHaveLength(3);
  await t.set(null);
  expect([await t.of(SHOP), await t.of(BLOG)]).toEqual(["", ""]);
});

test("with no people nobody may turn one on, as for every pick; the setups still show", async () => {
  const t = await a(["claude"], "none");
  expect(await t.get()).toMatchObject({ canEdit: false, setups: [{ id: "claude" }] });
  await expect(t.set("claude")).rejects.toThrow(ADMINS);
});

test("a bot made while a setup is on starts with its rules, once", async () => {
  const live = await fresh(db, "setups-live", [one.httpPort, two.httpPort], one);
  linked.push(live);
  const t = await a(["claude"], "two", live);
  await t.set("claude");
  const launches: Extract<SessionCall, { op: "launch" }>[] = [];
  await online(
    live,
    0,
    (call, m): Answer => {
      if (call.op === "subscribe") return snapshot(1, [], [])(call, m);
      if (call.op === "folder_make") return { kind: "folder", path: call.path };
      if (call.op === "project_env") return { kind: "project_env", secrets: [] };
      if (call.op === "repo_inspect") return { kind: "repo_facts", exists: true, isGit: false };
      if (call.op === "launch") {
        launches.push(call);
        return { kind: "launched", summary: session(call.sessionId, { projectId: call.projectId }) };
      }
      if (call.op === "read_file" || call.op === "repo_clone") return undefined;
      return { kind: "done" };
    },
    { capabilities: [CAP_REPOS, CAP_FOLDER_MAKE, CAP_LAUNCH_AHEAD] },
  );
  const { projectId } = await t.ok<ProjectAddOutput>("project_add", { machineId: M, create: true, intro: false, title: "Blog", path: "/home/dev/projects/blog" });
  const blog = { machineId: M, projectId: projectId as string };
  // In the transaction that made it.
  expect(await t.lines(blog)).toEqual(bullets(rulesOf("claude")));
  await until(() => launches.length > 0, "the new bot's lead");
  for (const rule of rulesOf("claude")) expect(JSON.stringify(launches[0])).toContain(rule);
  // A rule taken out there by hand stays out.
  await t.write(blog, `- ${rulesOf("claude")[0]}\n`);
  await two.service.db.transaction(t.id, (tx) => giveRules(tx, t.id, clock, blog));
  expect(await t.lines(blog)).toHaveLength(1);
});

test("a bot made while someone changes the settings doesn't wait: its lead's start gives it the rules", async () => {
  const t = await a(["claude"], "two");
  await t.set("claude");
  await t.bot(BLOG, "Blog");
  await one.service.db.transaction(t.id, async (tx) => {
    await lockSettings(tx);
    // Ends while the lock is held: it never waits.
    await two.service.db.transaction(t.id, (other) => giveRules(other, t.id, clock, BLOG, false));
  });
  expect((await t.get()).on?.drift).toEqual(["Blog doesn't have its rules yet"]);
  const prompt = await t.prompt(BLOG);
  for (const rule of rulesOf("claude")) expect(prompt).toContain(rule);
  expect((await t.get()).on?.drift).toEqual([]);
});

test("one person's rules reach the bots when a second person joins, and off takes out both", async () => {
  const t = await a(["claude"]);
  await t.set("claude");
  await t.join();
  expect((await t.get()).on?.drift).toEqual(["Shop doesn't have its rules yet"]);
  const prompt = await t.prompt();
  for (const rule of rulesOf("claude")) expect(prompt).toContain(rule);
  expect((await t.get()).on?.drift).toEqual([]);
  await t.set(null);
  expect([await t.mine(), await t.of(SHOP)]).toEqual(["", ""]);
});

test("lines already about models show word for word with where they are; only those named are taken out, and off puts them back", async () => {
  const t = await a(["claude", "openai"]);
  await t.bot(BLOG, "Blog");
  await t.writeMine("- Use Sonnet 5.5 for everything small\n- Short replies\n- Never use Grok 4.7\n");
  await t.write(SHOP, "- Reviews run on opus at max\n- Deploys go out on Friday\n");
  await t.write(BLOG, "- Reviews run on opus at max\n");
  await t.writeMine("- Reviewers think at xhigh effort\n", "reviews");
  const { conflicts } = await t.preview("claude-openai");
  expect(conflicts.map(({ text, where }) => ({ text, where }))).toEqual([
    { text: "Use Sonnet 5.5 for everything small", where: ["Your memory"] },
    { text: "Never use Grok 4.7", where: ["Your memory"] },
    { text: "Reviewers think at xhigh effort", where: ["Your memory, reviews"] },
    { text: "Reviews run on opus at max", where: ["Blog", "Shop"] },
  ]);
  const id = (text: string) => conflicts.find((c) => c.text.startsWith(text))!.id;

  // A line that turned up somewhere since is one the person hasn't seen: nothing changes.
  await t.write(BLOG, "");
  await expect(t.set("claude-openai", [id("Reviews")])).rejects.toThrow("Memory changed since you looked");
  expect(await t.pick("leads")).toEqual(AUTO);
  await t.write(BLOG, "- Reviews run on opus at max\n");

  await t.set("claude-openai", [id("Use Sonnet"), id("Reviews"), id("Reviewers")]);
  expect((await t.myLines()).slice(0, 2)).toEqual(["- Short replies", "- Never use Grok 4.7"]);
  expect(await t.mine()).not.toContain("reviews.md");
  expect([await t.of(SHOP), await t.of(BLOG)]).toEqual(["- Deploys go out on Friday\n", ""]);

  const off = await t.preview(null);
  // Each goes back where it was, and says so.
  expect(off.adds).toEqual([
    { where: "your memory", lines: ["Use Sonnet 5.5 for everything small", "Reviewers think at xhigh effort"] },
    { where: "each bot's memory", lines: ["Reviews run on opus at max"] },
  ]);
  await t.set(null);
  expect((await t.myLines()).filter((l) => !l.includes(".md)")).toSorted()).toEqual(["- Never use Grok 4.7", "- Short replies", "- Use Sonnet 5.5 for everything small"]);
  expect(await t.mine("reviews")).toBe("- Reviewers think at xhigh effort\n");
  // Into a memory left empty too.
  for (const r of [SHOP, BLOG]) expect(await t.lines(r)).toContain("- Reviews run on opus at max");
});

test("a limited bot the admin isn't on gives the rules up and gets its replaced lines back too, and nobody is told of it", async () => {
  const t = await a(["claude", "openai"], "two");
  await t.bot(BLOG, "Blog");
  const line = "Reviews run on opus at max";
  const on = async () => {
    await t.write(BLOG, `- ${line}\n`);
    await t.set("claude-openai", (await t.preview("claude-openai")).conflicts.map((c) => c.id));
    expect(await t.lines(BLOG)).toEqual(bullets(rulesOf("claude-openai")));
    await limitBot(db, t.id, BLOG, ["p-mem"]);
  };
  await on();
  const off = [await t.preview(null), await t.set(null)];
  expect(await t.lines(BLOG)).toEqual([`- ${line}`]);

  // Over to another: the old rules go, the line stays out, and the new rules come as its lead starts.
  await limitBot(db, t.id, BLOG);
  await on();
  const over = [await t.preview("openai"), await t.set("openai")];
  expect(await t.lines(BLOG)).toEqual([]);
  await viewing(byBot(BLOG), () => one.service.db.transaction(t.id, (tx) => giveRules(tx, t.id, clock, BLOG)));
  expect(await t.lines(BLOG)).toEqual(bullets(rulesOf("openai")));
  const last = await t.set(null);
  expect(await t.lines(BLOG)).toEqual([`- ${line}`]);
  expect(JSON.stringify([off, over, last])).not.toMatch(new RegExp(`blog|${line}`, "i"));
});

test("a limited bot's full memory keeps the setup on, and the refusal says neither its file nor its size", async () => {
  const t = await a(["claude"], "two");
  await t.bot(BLOG, "Blog");
  await db.admin`insert into memory_settings (team_id, key, value) values (${t.id}, 'topic', 1000)`;
  const topic = async (text: string) =>
    void (await db.admin`insert into memory_files (team_id, machine_id, project_id, person_id, name, text, updated_ms)
      values (${t.id}, ${M}, 'blog', '', 'quarterplan.md', ${text}, 0)
      on conflict (team_id, machine_id, project_id, person_id, name) do update set text = excluded.text`);
  await topic("- Reviews run on opus at max\n");
  await t.set("claude", (await t.preview("claude")).conflicts.map((c) => c.id));
  await topic(`- ${"x".repeat(995)}\n`);
  await limitBot(db, t.id, BLOG, ["p-mem"]);

  const before = await t.stored();
  const refused = (await t.set(null).catch((error: unknown) => error)) as Error;
  expect(refused).toBeInstanceOf(Error);
  expect(refused.message).toContain("A bot's memory has no room for the lines the setup replaced there. Nothing was changed.");
  expect(refused.message).not.toMatch(/blog|quarterplan|\d/i);
  expect(await t.stored()).toEqual(before);
  for (const r of [SHOP, BLOG]) expect(await t.lines(r)).toEqual(expect.arrayContaining(bullets(rulesOf("claude"))));
});

test("what goes back to another person's own memory is counted, never shown, to a second admin", async () => {
  const t = await a(["claude"]);
  await t.writeMine("- Use Sonnet for my secret project.\n");
  await t.set("claude", (await t.preview("claude")).conflicts.map((c) => c.id));
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p-adm', 'Adm', 'admin', 1)`;
  await two.service.db.transaction(t.id, (tx) => giveRules(tx, t.id, clock, SHOP));
  const admin = await mcpClient([two.httpPort], t.name, await key(db, t.id, "laptop", { role: "admin", human: true, person: "p-adm" }));
  const seen = await admin.call<AiSetupPreviewOutput>("ai_setup_preview", { setup: null });
  expect(JSON.stringify(seen)).not.toContain("secret project");
  expect(seen.adds).toEqual([{ where: "another person's memory", lines: [], hidden: 1 }]);
  expect(seen.removes).toEqual([{ where: "each bot's memory", lines: [...rulesOf("claude")] }, { where: "another person's memory", lines: [], hidden: 3 }]);
  // Its owner reads it as theirs.
  expect((await t.preview(null)).adds).toEqual([{ where: "your memory", lines: ["Use Sonnet for my secret project."] }]);
  expect(JSON.stringify(await t.set(null, undefined, admin))).not.toContain("secret project");
  expect(await t.myLines()).toEqual(["- Use Sonnet for my secret project."]);
  expect(JSON.stringify(await admin.call("memory_get", { projectRef: SHOP }))).not.toContain("secret project");
});

test("a setup switched while one person was left reaches the bots once a second joins again", async () => {
  const t = await a(["claude", "openai"], "two");
  await t.set("openai");
  await db.admin`update people set removed_ms = 1 where team_id = ${t.id} and person_id = 'p-mem'`;
  await t.set("claude");
  expect([await t.myLines(), await t.of(SHOP)]).toEqual([bullets(rulesOf("claude")), ""]);
  await db.admin`update people set removed_ms = null where team_id = ${t.id} and person_id = 'p-mem'`;
  expect((await t.get()).on?.drift).toEqual(["Shop doesn't have its rules yet"]);
  const prompt = await t.prompt();
  for (const rule of rulesOf("claude")) expect(prompt).toContain(rule);
  expect(await t.lines(SHOP)).toEqual(bullets(rulesOf("claude")));
  expect((await t.get()).on?.drift).toEqual([]);
});

test("a bot that isn't listed, a repo's checkout, gets the rules beside what its memory says", async () => {
  const t = await a(["claude"], "two");
  await t.bot(BLOG, "Blog");
  await db.admin`insert into repos (team_id, n, machine_id, project_id, name, checkout_machine_id, checkout_project_id)
    values (${t.id}, 1, ${M}, 'shop', 'blog', ${M}, 'blog')`;
  await t.write(BLOG, "- Deploys go out on Friday\n");
  await t.set("claude");
  expect(await t.lines(BLOG)).toEqual(["- Deploys go out on Friday"]);
  await two.service.db.transaction(t.id, (tx) => giveRules(tx, t.id, clock, BLOG));
  expect(await t.lines(BLOG)).toEqual(["- Deploys go out on Friday", ...bullets(rulesOf("claude"))]);
});

test("a rule edited since stays when it goes off or over to another, as does one the person had written before", async () => {
  const t = await a(["claude", "openai"]);
  const [agents, normal, risky] = rulesOf("claude") as [string, string, string];
  await t.writeMine(`- ${normal}\n`);
  expect(await t.preview("claude")).toMatchObject({ adds: [{ where: "your memory", lines: [agents, risky] }], conflicts: [] });
  await t.set("claude");
  const edited = "Agents run on Opus 5.6, always at max.";
  await t.writeMine((await t.mine()).replace(agents, edited));
  expect((await t.preview(null)).removes).toEqual([{ where: "your memory", lines: [risky] }]);
  expect((await t.preview("openai")).removes).toEqual([{ where: "your memory", lines: [risky] }]);
  await t.set("openai");
  expect(await t.myLines()).toEqual([`- ${normal}`, `- ${edited}`, ...bullets(rulesOf("openai"))]);
  await t.set(null);
  expect(await t.myLines()).toEqual([`- ${normal}`, `- ${edited}`]);
});

test("picking another swaps the rules and keeps the picks from before the first", async () => {
  const t = await a(["claude", "openai"]);
  await t.ok("ai_picks_set", { part: "leads", pick: OPUS_OLD });
  await t.set("claude-openai");
  expect(await t.preview("openai")).toMatchObject({ leads: { from: "Opus 5.6, high", to: "GPT-6.3 Astra, high" }, adds: [{ where: "your memory", lines: rulesOf("openai") }], removes: [{ where: "your memory", lines: rulesOf("claude-openai") }], conflicts: [] });
  await t.set("openai");
  expect(await t.pick("leads")).toEqual(ASTRA_HIGH);
  expect(await t.myLines()).toEqual(bullets(rulesOf("openai")));
  await t.set(null);
  expect(await t.pick("leads")).toEqual(OPUS_OLD);
  expect(await t.mine()).toBe("");
});

test("a Leads pick changed by hand says so and is never moved: off leaves it, on again pins it", async () => {
  const t = await a(["claude"]);
  await t.set("claude");
  await t.ok("ai_picks_set", { part: "leads", pick: { ...OPUS_OLD, reasoning: "high" } });
  await t.ok("ai_picks_set", { part: "agents", pick: OPUS_HIGH });
  await t.ok("ai_model_set", { model: "claude-opus-5-6", enabled: false });
  expect((await t.get()).on?.drift).toEqual(["Leads now run on Opus 5.5, high", "Agents are pinned to Opus 5.6, high", "Opus 5.6 is switched off"]);
  expect((await t.preview("claude")).leads).toEqual({ from: "Opus 5.5, high", to: "Opus 5.6, high" });
  expect((await t.preview(null)).leads).toBeUndefined();
  await t.set(null);
  expect(await t.pick("leads")).toEqual({ ...OPUS_OLD, reasoning: "high" });
});

test("a provider disconnected later shows as what no longer matches, and the setup stays to be turned off", async () => {
  const t = await a(["claude", "openai"]);
  await t.set("claude-openai");
  await db.admin`delete from claude_accounts where team_id = ${t.id} and account = 'openai'`;
  const out = await t.get();
  expect(out.setups.map((s) => s.id)).toEqual(["claude"]);
  expect(out.on?.drift).toEqual(["OpenAI isn't connected"]);
  expect((await t.set(null)).on).toBeUndefined();
});

test("with every provider disconnected the setup that is on says so in one line and can still be turned off", async () => {
  const t = await a(["claude", "openai", "google"]);
  await t.set("claude-openai-google");
  await db.admin`delete from claude_accounts where team_id = ${t.id}`;
  const out = await t.get();
  expect(out.setups).toEqual([]);
  expect(out.on?.drift).toEqual(["Claude, OpenAI and Google aren't connected"]);
  expect((await t.set(null)).on).toBeUndefined();
});

test("with no computer of the workspace's to say otherwise, a setup whose only key went says so", async () => {
  const t = await a(["claude"]);
  await db.admin`delete from machine_links where team_id = ${t.id}`;
  // The workspace's own key, which claude_hub_api_remove takes.
  await db.admin`update claude_accounts set account = 'hub' where team_id = ${t.id}`;
  await t.set("claude");
  expect((await t.get()).on?.drift).toEqual([]);
  await t.ok("claude_hub_api_remove", {});
  const out = await t.get();
  expect(out.setups).toEqual([]);
  expect(out.on?.drift).toEqual(["Claude isn't connected"]);
});

test("before the first bot, each line a setup adds or takes out of your memory has its Undo", async () => {
  const t = await a(["claude"]);
  await db.admin`delete from projects where team_id = ${t.id}`;
  await t.writeMine("- Use Sonnet for everything\n");
  await t.set("claude", (await t.preview("claude")).conflicts.map((c) => c.id));
  expect(await t.myLines()).toEqual(bullets(rulesOf("claude")));

  const recent = async () => (await t.ok<MemoryGetOutput>("memory_get", {})).changes ?? [];
  const changes = await recent();
  expect(changes.map((c) => c.text).sort()).toEqual(["Took out: Use Sonnet for everything", ...rulesOf("claude").map((r) => `Added: ${r}`)].sort());
  for (const c of changes) await t.ok("memory_undo", { projectRef: c.projectRef, messageId: c.messageId }, t.second);
  expect(await t.mine()).toBe("- Use Sonnet for everything\n");
  // The first bot made later changes none of that.
  await t.bot(SHOP, "Shop");
  expect((await recent()).map((c) => c.remembered?.undone)).toEqual(changes.map(() => true));
});

test("deleting a bot keeps the Undo of the lines a setup added to your own memory", async () => {
  const t = await a(["claude"]);
  await t.set("claude");
  await one.service.db.transaction(t.id, (tx) => erase(tx, STAND_INS.erasing, SHOP));
  await db.admin`delete from projects where team_id = ${t.id}`;
  expect(await t.myLines()).toEqual(bullets(rulesOf("claude")));
  const changes = (await t.ok<MemoryGetOutput>("memory_get", {})).changes ?? [];
  expect(changes.map((c) => c.text).sort()).toEqual(rulesOf("claude").map((r) => `Added: ${r}`).sort());
  for (const c of changes) await t.ok("memory_undo", { projectRef: c.projectRef, messageId: c.messageId }, t.second);
  expect(await t.mine()).toBe("");
});

test("off gives a replaced line back to a bot that is another bot's repo meanwhile", async () => {
  const t = await a(["claude"], "two");
  await t.bot(BLOG, "Blog");
  await t.write(BLOG, "- Reviews run on Sonnet\n- Deploy on Fridays\n");
  await t.set("claude", (await t.preview("claude")).conflicts.map((c) => c.id));
  expect(await t.lines(BLOG)).toEqual(["- Deploy on Fridays", ...bullets(rulesOf("claude"))]);
  await t.ok("project_archive", { ...BLOG, archived: true });
  await one.service.db.transaction(t.id, (tx) => repos.attach(tx, SHOP, "blog" as never, BLOG));

  expect((await t.preview(null)).adds).toEqual([{ where: "Blog's memory", lines: ["Reviews run on Sonnet"] }]);
  await t.set(null);
  await one.service.db.transaction(t.id, (tx) => repos.detach(tx, SHOP, "blog" as never));
  await t.ok("project_archive", { ...BLOG, archived: false });
  expect(await t.lines(BLOG)).toEqual(["- Deploy on Fridays", "- Reviews run on Sonnet"]);
  expect(await t.of(SHOP)).toBe("");
});

test("a line that comes back when a setup goes off, a switch between or not, is still by whoever wrote it, from when they did", async () => {
  const t = await a(["claude", "openai"], "two");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p-adm', 'Adm', 'admin', 2)`;
  const adm = await mcpClient([two.httpPort], t.name, await key(db, t.id, "laptop", { role: "admin", human: true, person: "p-adm" }));
  const authors = async () => (await t.ok<MemoryGetOutput>("memory_get", { projectRef: SHOP })).files?.[0]?.authors;
  const at = clock.at;
  try {
    // The second reads as a rule of the setup switched to, which puts it back before the setup goes off.
    for (const text of ["Reviews run on Sonnet", rulesOf("openai")[0]!]) {
      await t.ok("memory_set", { scope: "project", projectRef: SHOP, text: `- ${text}\n` }, adm);
      const before = await authors();
      expect(before).toMatchObject([{ text, by: { name: "Adm" } }]);
      for (const over of [undefined, "openai"]) {
        clock.at += 60_000;
        await t.set("claude-openai", (await t.preview("claude-openai")).conflicts.map((c) => c.id));
        expect(await t.lines(SHOP)).toEqual(bullets(rulesOf("claude-openai")));
        // The rules themselves are by whoever turned it on.
        expect((await authors())?.map((x) => x.by?.name)).toEqual(rulesOf("claude-openai").map(() => "Own"));
        if (over !== undefined) {
          await t.set(over);
          expect((await authors())?.map((x) => x.by?.name)).toEqual(rulesOf(over).map((r) => (r === text ? "Adm" : "Own")));
        }
        await t.set(null);
        expect(await authors()).toEqual(before);
      }
    }
  } finally {
    clock.at = at;
  }
});

test("a memory with no room says which, and nothing changes", async () => {
  const t = await a(["claude"], "two");
  await db.admin`insert into memory_files (team_id, machine_id, project_id, person_id, name, text, updated_ms)
    values (${t.id}, ${M}, 'shop', '', 'MEMORY.md', ${`- ${"x".repeat(1_000_000)}\n`}, 0)`;
  expect((await t.preview("claude")).full).toMatch(/^Shop has no room for these rules: it would be [\d,]+ characters, and its limit is [\d,]+\./);
  await expect(t.set("claude")).rejects.toThrow("Shop has no room");
  expect([await t.pick("leads"), (await t.get()).on, await t.stored()]).toEqual([AUTO, undefined, undefined]);
});

test("a member sees which one is on and changes nothing; a bot's own picks are named", async () => {
  const t = await a(["claude"], "two");
  await t.ok("ai_picks_set", { ...SHOP, part: "leads", pick: OPUS_OLD });
  expect((await t.preview("claude")).ownPicks).toEqual([{ bot: "Shop", parts: ["leads"] }]);
  await t.set("claude");
  const member = await t.member();
  expect(await t.get(member)).toMatchObject({ canEdit: false, on: { setup: { id: "claude" } } });
  for (const [tool, input] of [["ai_setup_set", { setup: null }], ["ai_setup_preview", { setup: "claude" }]] as const) {
    const out = await member.call<Refused>(tool, input);
    expect(out.refused).toMatchObject({ code: "forbidden", message: expect.stringContaining(ADMINS) });
  }
  expect((await t.get()).on).toBeDefined();
});

test("one team's setup is never another's: it neither shows nor moves there", async () => {
  const [x, y] = [await a(["claude"]), await a(["claude"])];
  await x.set("claude");
  expect((await y.get()).on).toBeUndefined();
  await expect(y.set(null)).rejects.toThrow("No recommended setup is on");
  expect([await y.pick("leads"), await y.mine()]).toEqual([AUTO, ""]);
  await one.service.db.transaction(y.id, async (tx) => {
    expect(await tx`select 1 from model_setup`).toEqual([]);
    expect((await tx`update model_setup set data = '{}'::jsonb`).count).toBe(0);
    expect((await tx`delete from model_setup`).count).toBe(0);
  });
  await expect(one.service.db.transaction(y.id, (tx) => tx`insert into model_setup (team_id, id, data) values (${x.id}, 1, '{}'::jsonb)`)).rejects.toThrow("row-level security");
  expect((await x.get()).on?.setup.id).toBe("claude");
  // The team's deletion takes its row.
  await db.admin`delete from teams where team_id = ${x.id}`;
  expect(await x.stored()).toBeUndefined();
});

test("two admins at once, on two instances: one whole setup is on, with its rules once and the picks from before kept", async () => {
  const t = await a(["claude", "openai"]);
  await t.ok("ai_picks_set", { part: "leads", pick: OPUS_OLD });
  for (let round = 0; round < 5; round++) {
    // The same one twice, then two different ones.
    await Promise.all([t.set("claude-openai", undefined, t.first), t.set("claude-openai", undefined, t.second)]);
    expect(await t.myLines()).toEqual(bullets(rulesOf("claude-openai")));
    await Promise.all([t.set("claude", undefined, t.first), t.set("openai", undefined, t.second), t.ok("ai_model_set", { model: "claude-sonnet-5-5", enabled: round % 2 === 0 })]);
    const on = (await t.get()).on!;
    expect(on.drift).toEqual([]);
    expect(await t.myLines()).toEqual(bullets(rulesOf(on.setup.id)));
    expect(await t.pick("leads")).toEqual(on.setup.id === "claude" ? OPUS_HIGH : ASTRA_HIGH);
    // Off twice: one takes it out, the other finds none on.
    const off = await Promise.allSettled([t.set(null, undefined, t.first), t.set(null, undefined, t.second)]);
    expect(off.map((o) => o.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect([await t.mine(), await t.pick("leads")]).toEqual(["", OPUS_OLD]);
  }
});

test("someone leaving, or a bot made, while a setup goes on loses nobody's lines: those memories get the rules at the lead's next start", async () => {
  const t = await a(["claude"], "two");
  await db.admin`insert into memory_files (team_id, machine_id, project_id, person_id, name, text, updated_ms) values (${t.id}, '', '', 'p-own', 'user.md', '- Preserve this line\n', 1)
    on conflict (team_id, machine_id, project_id, person_id, name) do update set text = excluded.text`;
  const leaving = await t.member();
  onceLocked(async () => {
    await t.ok("person_leave", {}, leaving);
    await t.bot(BLOG, "Blog");
    await db.admin`insert into memory_files (team_id, machine_id, project_id, person_id, name, text, updated_ms) values (${t.id}, ${M}, 'blog', '', 'MEMORY.md', '- And this one\n', 1)`;
  });
  await t.set("claude");
  expect([await t.myLines(), await t.lines(BLOG)]).toEqual([["- Preserve this line"], ["- And this one"]]);
  expect(await t.lines(SHOP)).toEqual(bullets(rulesOf("claude")));
  await t.prompt(BLOG);
  expect(await t.myLines()).toEqual(["- Preserve this line", ...bullets(rulesOf("claude"))]);
  await t.set(null);
  expect([await t.myLines(), await t.lines(SHOP), await t.lines(BLOG)]).toEqual([["- Preserve this line"], [], ["- And this one"]]);
});

test("removing the computer a lead runs on while a setup changes that lead's model: each waits its turn, neither fails", async () => {
  const t = await a(["claude"]);
  await t.ok("ai_picks_set", { part: "leads", pick: OPUS_OLD });
  await t.prompt();
  let removed: Promise<unknown> | undefined;
  onceLocked(async () => {
    removed = t.ok("machine_remove", { machineId: M }, t.second);
    removed.catch(() => {});
    // It holds what it takes first, and waits for this change's locks.
    await until(async () => (await db.admin`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%advisory_xact_lock%'`).length > 0);
  });
  expect((await t.set("claude")).on?.setup.id).toBe("claude");
  await removed;
  expect([await t.pick("leads"), await t.myLines()]).toEqual([OPUS_HIGH, bullets(rulesOf("claude"))] as never);
  expect(await db.admin`select 1 from projects where team_id = ${t.id} and machine_id = ${RUNNER_ID} and project_id = 'shop'`).toHaveLength(1);
});

test("a change that fails half way leaves nothing of it", async () => {
  const t = await a(["claude"]);
  await t.writeMine("- Short replies\n");
  await db.admin.unsafe(`create function no_leads() returns trigger language plpgsql as $$ begin if new.part = 'leads' then raise exception 'no pick'; end if; return new; end $$;
    create trigger no_leads before insert or update on ai_picks for each row execute function no_leads()`);
  try {
    await expect(t.set("claude")).rejects.toThrow();
  } finally {
    await db.admin.unsafe("drop trigger no_leads on ai_picks; drop function no_leads()");
  }
  expect([await t.stored(), await t.mine(), await t.pick("leads"), await t.changes()]).toEqual([undefined, "- Short replies\n", AUTO, []] as never);
  await t.set("claude");
  expect(await t.myLines()).toHaveLength(4);
});

test("a machine's bots moved to fleetd's computers keep their rules, and off takes them out there; a deleted bot's lines leave the setup", async () => {
  const t = await a(["claude"], "two");
  await t.bot(BLOG, "Blog");
  await t.set("claude");
  await one.service.db.transaction(t.id, (tx) => erase(tx, STAND_INS.erasing, BLOG));
  expect(JSON.stringify(await t.stored())).not.toContain('"blog"');
  // Its row goes with the node's word, after its erase.
  await db.admin`delete from projects where team_id = ${t.id} and project_id = 'blog'`;
  await db.admin`insert into machines (team_id, machine_id, data) values (${t.id}, ${RUNNER_ID}, ${{ machineId: RUNNER_ID, name: "fleetd", status: "online" }}::jsonb) on conflict do nothing`;
  await one.service.db.transaction(t.id, (tx) => moveBots(tx, clock, M));
  const moved = { machineId: RUNNER_ID, projectId: "shop" };
  expect((await t.stored())?.given.map((g) => g.target)).toEqual([{ project: moved }]);
  expect(await t.lines(moved)).toEqual(bullets(rulesOf("claude")));
  expect((await t.get()).on?.drift).toEqual([]);
  await t.set(null);
  expect(await t.of(moved)).toBe("");
});
