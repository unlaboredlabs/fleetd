// What one person changes for the whole workspace reaches a limited bot they aren't on too, and neither the answer nor
// their events name it. Each test has the limited bot `pay` beside the open `web`; Ada, who makes every change, is on
// `web` alone. Two instances, and the object store's stand-in.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { AttachmentId } from "fleetd/contracts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Caller, Tx } from "../../src/area.ts";
import { ARTIFACT_VERSIONS_KEPT, keepVersion } from "../../src/artifacts/artifacts.ts";
import { remove, take } from "../../src/artifacts/attachments.ts";
import { deliverPendingInstructions } from "../../src/artifacts/instructions_migration.ts";
import { flush, objects, putThen } from "../../src/artifacts/objects.ts";
import { bundlePath, deleteSkill } from "../../src/artifacts/skills.ts";
import { HELD_JOB } from "../../src/chat/follow.ts";
import { agentSends, agentSendsBy } from "../../src/chat/messages.ts";
import { cut } from "../../src/github/handed.ts";
import { forEveryBot } from "../../src/hidden.ts";
import type { Instance } from "../../src/instance.ts";
import { CANCEL_JOB } from "../../src/leads/chat.ts";
import { endRemovedRepos, START_WAITING_JOB } from "../../src/leads/follow.ts";
import { promptsStart } from "../../src/leads/prompts.ts";
import { ended, nameForNew, starting } from "../../src/google/server.ts";
import * as google from "../../src/google/store.ts";
import { markSwitches } from "../../src/leads/fresh.ts";
import { worksOn } from "../../src/leads/history.ts";
import { cantRunAgents } from "../../src/machines/own_runners.ts";
import { say, toTeam } from "../../src/mcp_servers/sign_in.ts";
import { adoptSharedMode, cardForget, settleTrains } from "../../src/projects/settings.ts";
import { bindWork, repos, takenAt } from "../../src/projects/store.ts";
import { insert as makeLink, openCount, openLinks } from "../../src/share_links/rows.ts";
import { change, homeSlot, slotState } from "../../src/tasks/slots.ts";
import { signinsChanged } from "../../src/tasks/signed_out.ts";
import { mainRedLines } from "../../src/train/main_red.ts";
import { create } from "../../src/train/records.ts";
import { DELIVER_JOB, redeliver } from "../../src/vault/deliver.ts";
import { purge } from "../../src/vault/store.ts";
import { byPerson, bySystem, viewing } from "../../src/viewer.ts";
import { s3StandIn } from "../artifacts/s3.ts";
import { envPatch, limitBot, mcpClient, personKey, project, type TestDb, team, startPair, stopCluster, whole } from "../harness.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };
const AT = new Date(clock.now()).toISOString();
const ADA = "p_adaadaada";
const SHOP = "github.com/acme/shop";
const WEB = { machineId: "m1", projectId: "web" };
const PAY = { machineId: "m2", projectId: "pay" };
const caller = { keyId: "key_ada", name: "desk", prefix: "fld_", createdAt: "", kind: "human", grants: [{ role: "admin", machines: "*" }], person: { personId: ADA, name: "Ada" } } as unknown as Caller;

const s3 = s3StandIn();
let db: TestDb;
let one: Instance;
let two: Instance;
let t: string;
let teams = 0;
let ada: Awaited<ReturnType<typeof mcpClient>>;
let restoreEnv = () => {};

beforeAll(async () => {
  restoreEnv = envPatch(s3.env());
  ({ db, one, two } = await startPair({ clock }));
});
afterAll(async () => {
  await stopCluster(db, one, two);
  restoreEnv();
  s3.stop();
});

const seed = (work: (tx: Tx) => Promise<unknown>) => whole(one.service.db, t, work);
/** As Ada's own call sees it. */
const asAda = <T>(work: (tx: Tx) => Promise<T>) => viewing(byPerson(ADA), () => two.service.db.transaction(t, work));
const jobs = async (kind: string) => (await db.admin<{ data: Record<string, unknown> }[]>`select data from jobs where team_id = ${t} and kind = ${kind}`).map((j) => j.data);
/** The answer and every event Ada gets, in one text. */
const told = async (answer: unknown) => {
  const text = JSON.stringify([answer, await ada.call("events_wait", { cursor: 0, timeoutSec: 1 })]);
  expect(text).toContain("the first event");
  return text;
};

beforeEach(async () => {
  const name = `t${++teams}`;
  t = await team(db, name);
  ada = await mcpClient([one.httpPort, two.httpPort], name, await personKey(db, t, "Ada", ADA));
  for (const r of [WEB, PAY]) await project(db, t, r.machineId, r.projectId);
  await limitBot(db, t, PAY, [], false);
  // One event she may read, so that `told` never waits for a first one: this clock stands still.
  await seed((tx) => tx`insert into events (created_ms, type, machine_id, data) values (1, 'project.settings', 'm1', ${{ at: AT, type: "project.settings", summary: "the first event", machineId: "m1", projectId: "web", data: { projectRef: WEB } }}::jsonb)`);
});

const repo = (r: typeof WEB, n: number) => seed((tx) => tx`insert into repos (n, machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key, base)
  values (${n}, ${r.machineId}, ${r.projectId}, 'shop', ${r.machineId}, ${r.projectId}, ${SHOP}, 'main')`);
const train = (r: typeof WEB) => seed((tx) => tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values ('acme/shop', ${r.machineId}, ${r.projectId}, 0)`);
const trainOf = async () => (await db.admin<{ bot: string }[]>`select project_id as bot from trains where team_id = ${t}`).map((x) => x.bot);
const archived = (r: typeof WEB) => seed((tx) => tx`insert into project_settings (machine_id, project_id, archived_ms) values (${r.machineId}, ${r.projectId}, 1)`);
const lead = (r: typeof WEB, more: { on?: string; launched?: string } = {}) =>
  seed((tx) => tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation, thread_machine, profile_launched)
    values (${r.machineId}, ${r.projectId}, ${`th-${r.projectId}`}, ${AT}, 1, ${more.on ?? null}, ${more.launched ?? null})`);

test("a sign-in or key saved: a limited bot's held messages and its orders waiting for a model start again", async () => {
  await lead(PAY);
  await seed(async (tx) => {
    const [c] = await tx<{ id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', 'm2') returning connection_id as id`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms) values ('m2', ${c!.id}, 1, 0)`;
    await tx`insert into chat_messages (machine_id, project_id, seq, created_ms, held, data) values ('m2', 'pay', 1, 1, 1, '{}')`;
  });
  // A second limited bot has no lead yet, and an order that waits for one.
  const { workstreamId } = await project(db, t, "m2", "hr");
  await limitBot(db, t, { machineId: "m2", projectId: "hr" }, [], false);
  await seed((tx) => tx`insert into lead_triggers (machine_id, project_id, trigger, quiet, at_ms) values ('m2', 'hr', ${{ kind: "intent", workstreamId }}::jsonb, false, 1)`);
  await asAda(signinsChanged);
  expect((await jobs(HELD_JOB)).map((j) => j.machineId).sort()).toEqual([RUNNER_ID, "m2"].sort());
  expect(await jobs(START_WAITING_JOB)).toEqual([{ machineId: "m2", projectRef: { machineId: "m2", projectId: "hr" }, signIn: true }]);
  expect(await told(undefined)).not.toMatch(/pay|"hr"/);
});

test("a repo's train goes to the limited bot that has the repo too, once the train's own is archived", async () => {
  await repo(WEB, 1);
  await repo(PAY, 2);
  await train(WEB);
  const answer = await ada.call("project_archive", { ...WEB, archived: true });
  expect(await trainOf()).toEqual(["pay"]);
  expect(await told(answer)).not.toContain("pay");
});

test("a repo's train goes to the limited bot that has the repo too, once the train's own is deleted", async () => {
  await repo(WEB, 1);
  await repo(PAY, 2);
  await train(WEB);
  await seed(async (tx) => {
    await tx`delete from workstreams where project_id = 'web'`;
    await tx`delete from repos where project_id = 'web'`;
    await tx`delete from projects where project_id = 'web'`;
  });
  await asAda((tx) => settleTrains(tx, [WEB]));
  expect(await trainOf()).toEqual(["pay"]);
  expect(await told(undefined)).not.toContain("pay");
});

test("a repo's train of an archived limited bot goes to the bot that takes the repo", async () => {
  await repo(PAY, 1);
  await train(PAY);
  await archived(PAY);
  await repo(WEB, 2);
  await asAda((tx) => settleTrains(tx, [WEB]));
  expect(await trainOf()).toEqual(["web"]);
});

test("a pull request goes behind a limited bot's in the same repo's train", async () => {
  const change = (r: typeof WEB, n: number) => ({ repo: "acme/shop", prNumber: n, state: "queued", projectRef: r, createdAt: AT, updatedAt: AT }) as never;
  await seed((tx) => create(tx, change(PAY, 1)));
  const made = await asAda((tx) => create(tx, change(WEB, 2)));
  const rows = await db.admin<{ bot: string }[]>`select project_id as bot from changes where team_id = ${t} order by train_order, n desc`;
  expect(rows.map((x) => x.bot)).toEqual(["pay", "web"]);
  expect(await told(made)).not.toContain("pay");
});

type Made = { profile: { id: number; name: string } };
const profile = async () => (await ada.call<Made>("profile_create", { name: "quick", model: "claude-opus-5-5", effort: "low" })).profile;

test("a profile renamed: a limited bot's agents not yet ended are on it by its new name", async () => {
  const { id } = await profile();
  await seed((tx) => tx`insert into tasks (machine_id, project_id, workstream_id, state, data) values ('m2', 'pay', 'W2', 'queued', '{"profile":"quick"}')`);
  const answer = await ada.call("profile_update", { id, name: "swift" });
  expect(await db.admin`select data ->> 'profile' as on from tasks where team_id = ${t}`).toEqual([{ on: "swift" }]);
  expect(await told(answer)).not.toContain("pay");
});

test("a profile changed: a limited bot's own pick that runs on it moves with it", async () => {
  const { id } = await profile();
  await seed((tx) => tx`insert into ai_picks (machine_id, project_id, part, model, effort) values ('m2', 'pay', 'agents', 'claude-opus-5-5', 'low')`);
  const answer = await ada.call("profile_update", { id, effort: "medium" });
  expect(await db.admin`select effort from ai_picks where team_id = ${t} and project_id = 'pay'`).toEqual([{ effort: "medium" }]);
  expect(await told(answer)).not.toContain("pay");
});

test("a profile deleted: no limited bot keeps it as its choice", async () => {
  const { id } = await profile();
  await seed(async (tx) => {
    await tx`insert into project_profiles (machine_id, project_id, profile_id) values ('m2', 'pay', ${id})`;
    await tx`insert into project_settings (machine_id, project_id, lead_profile) values ('m2', 'pay', ${id})`;
  });
  const answer = await ada.call("profile_delete", { id });
  expect(await db.admin`select 1 from project_profiles where team_id = ${t}`).toEqual([]);
  expect(await db.admin`select lead_profile from project_settings where team_id = ${t} and project_id = 'pay'`).toEqual([{ lead_profile: null }]);
  expect(await told(answer)).not.toContain("pay");
});

test("a profile a limited bot's agent is still to start on isn't deleted, and whose agent it is isn't said", async () => {
  const { id } = await profile();
  await seed(async (tx) => {
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, data) values ('m2', 'pay', 'W2', 'queued', '{"profile":"quick"}')`;
    await tx`insert into project_profiles (machine_id, project_id, profile_id) values ('m2', 'pay', ${id})`;
  });
  const answer = await ada.call("profile_delete", { id });
  expect(answer).toMatchObject({ refused: { code: "invalid", message: "quick is in use by agents that haven't ended yet." } });
  expect(await db.admin`select 1 as kept from profiles p join project_profiles c on c.team_id = p.team_id and c.profile_id = p.id where p.team_id = ${t} and p.name = 'quick'`).toEqual([{ kept: 1 }]);
  expect(await told(answer)).not.toMatch(/pay|\bT\d/);
  await seed((tx) => tx`update tasks set state = 'done'`);
  expect(await ada.call("profile_delete", { id })).toMatchObject({ ok: true });
});

test("the workspace's model for leads changed: a limited bot's lead that follows it switches too", async () => {
  await lead(WEB);
  await lead(PAY);
  const answer = await ada.call("ai_picks_set", { part: "leads", pick: { model: "claude-opus-5-5", reasoning: "low" } });
  const rows = await db.admin<{ bot: string; marked: boolean }[]>`select project_id as bot, switch_candidate is not null or switch_due <> 0 as marked from leads where team_id = ${t} order by project_id`;
  expect(rows).toEqual([{ bot: "pay", marked: true }, { bot: "web", marked: true }]);
  expect(await told(answer)).not.toContain("pay");
});

test("a shared variable changed: the computer a limited bot's lead runs on hears of it too", async () => {
  await lead(PAY, { on: "m3" });
  await asAda((tx) => redeliver(tx, { kind: "env", machineId: "m2", meta: {} } as never));
  expect((await jobs(DELIVER_JOB)).map((j) => j.machineId).sort()).toEqual(["m2", "m3"]);
});

/** The same bytes in the store, as `web`'s and as `pay`'s; what is left of them after `gone` ran as Ada. */
async function bytesLeft(path: readonly string[], rows: (tx: Tx) => Promise<unknown>, gone: () => Promise<unknown>): Promise<boolean> {
  await viewing(bySystem("the test puts the files of both bots there"), () => putThen(one.service, t, [{ path, data: new TextEncoder().encode("same"), type: "text/plain" }], rows as never));
  await gone();
  await flush(one.service, t);
  return [...s3.objects.keys()].some((k) => k.endsWith(path.join("/")) && k.includes(t));
}
const file = (tx: Tx, n: number, key: string | null) => tx`insert into attachments (n, sha256, name, mime, bytes, by, created_ms, project) values (${n}, 'aa11', 'plan.txt', 'text/plain', 4, 'key_ada', 1, ${key})`;

test("a file taken out of a bot leaves the bytes a limited bot's file has too", async () => {
  const left = await bytesLeft(["attachments", "aa11"], async (tx) => [await file(tx, 1, "m1/web"), await file(tx, 2, "m2/pay")], () =>
    asAda((tx) => remove({ tx, team: t, caller, clock, service: two.service } as never, { projectRef: WEB, attachmentId: "F1" })));
  expect(left).toBe(true);
  expect(await told(undefined)).not.toContain("pay");
});

test("an upload used as a picture leaves the bytes a limited bot's file has too", async () => {
  const left = await bytesLeft(["attachments", "aa11"], async (tx) => [await file(tx, 1, null), await file(tx, 2, "m2/pay")], () =>
    asAda((tx) => take(tx, two.service, t, caller, "F1" as AttachmentId)));
  expect(left).toBe(true);
});

test("a skill deleted leaves the folder a limited bot's skill has too", async () => {
  const skill = (tx: Tx, r: typeof WEB) => tx`insert into skills (machine_id, project_id, name, text, bundle_sha, updated_ms) values (${r.machineId}, ${r.projectId}, 'pdf', 'x', 'bb22', 1)`;
  const left = await bytesLeft(bundlePath("bb22"), async (tx) => [await skill(tx, WEB), await skill(tx, PAY)], () =>
    asAda((tx) => deleteSkill(tx, t, objects(two.service, t, tx), "project", WEB, "pdf")));
  expect(left).toBe(true);
});

test("a report's oldest version dropped leaves the bytes a limited bot's report has too", async () => {
  const words = (content: string) => ({ title: "Plan", format: "md", content, by: "Ada", atMs: 1 }) as never;
  const sha = new Bun.CryptoHasher("sha256").update("the plan").digest("hex");
  await keepVersion(one.service, t, WEB, "plan", words("the plan"));
  await whole(one.service.db, t, (tx) => tx`insert into artifact_versions (machine_id, project_id, name, version, title, format, by_name, content, at_ms, sha256, bytes)
    values ('m2', 'pay', 'plan', 1, 'Plan', 'md', 'Bo', '', 1, ${sha}, 8)`);
  await viewing(byPerson(ADA), async () => {
    for (let n = 2; n <= ARTIFACT_VERSIONS_KEPT + 1; n++) await keepVersion(two.service, t, WEB, "plan", words(`the plan, ${n}`));
  });
  expect(await db.admin`select 1 from artifact_versions where team_id = ${t} and project_id = 'web' and sha256 = ${sha}`).toEqual([]);
  await flush(one.service, t);
  expect([...s3.objects.keys()].some((k) => k.endsWith(sha) && k.includes(t))).toBe(true);
});

test("GitHub tokens cut off: those a limited bot's agents hold are renewed too", async () => {
  await seed(async (tx) => {
    await tx`insert into github_handed_tokens (token_key, kind, installation_id, sealed, expires_ms) values ('k', 'installation', 7, '', 9)`;
    for (const table of ["github_order_tokens", "github_order_read_tokens"])
      await tx`insert into ${tx(table)} (machine_id, project_id, workstream_id, checkout_machine_id, checkout_project_id, expires_ms, margin_ms) values ('m2', 'pay', '1', 'm2', 'pay', 9, 0)`;
  });
  expect(await asAda((tx) => cut(tx, clock.now(), 7))).toBe(1);
  const rows = await db.admin<{ ends: number }[]>`select expires_ms::int as ends from github_order_tokens where team_id = ${t} union all select expires_ms::int from github_order_read_tokens where team_id = ${t}`;
  expect(rows.map((r) => r.ends)).toEqual([0, 0]);
});

test("a prompt's default changed: a limited bot with its own wording is told, whoever's call comes first after the update", async () => {
  await seed(async (tx) => {
    await tx`delete from prompt_releases`;
    await tx`insert into prompt_overrides (machine_id, project_id, id, text, base) values ('m2', 'pay', 'lead.intro', 'ours', 'an older one')`;
  });
  await asAda((tx) => promptsStart(tx, clock));
  const raised = await db.admin<{ bot: string }[]>`select data -> 'projectId' as bot from events where team_id = ${t} and type = 'prompt.default_changed'`;
  expect(raised.map((r) => r.bot)).toEqual(["pay"]);
  expect(await told(undefined)).not.toContain("pay");
});

test("work for every bot runs as it is in a transaction that doesn't say which bots are hidden", async () => {
  const found = await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t}, true)`;
    return await forEveryBot(tx as never, "the test", async () => await tx`select nullif(current_setting('fleetd.hidden', true), '') as hidden`);
  });
  expect([...found]).toEqual([{ hidden: null }]);
});

test("a team's old instructions are put into a limited bot's memory too, before they are dropped", async () => {
  await seed(async (tx) => {
    await tx`insert into people (person_id, name, role, created_ms) values ('p_bobbobbob', 'Bob', 'member', 2)`;
    await tx`insert into prompt_overrides (machine_id, project_id, id, text) values ('', '', 'instructions', 'Write short answers.')`;
  });
  await asAda((tx) => deliverPendingInstructions(tx, clock.now()));
  const rows = await db.admin<{ bot: string }[]>`select project_id as bot from memory_files where team_id = ${t} and text like '%Write short answers.%'`;
  expect(rows.map((r) => r.bot)).toContain("pay");
  expect(await told(undefined)).not.toContain("pay");
});

const capped = (max: number) => seed((tx) => tx`insert into slot_machine_caps (machine_id, name, auto, why, max_agents) values ('m1', 'devbox', 1, 'measured', ${max})`);
const claim = (holder: string, r: typeof WEB, state: string, n: number) => seed((tx) => tx`insert into slot_claims (holder, machine_id, project_id, priority, state, order_n) values (${holder}, 'm1', ${r.projectId}, 'work', ${state}, ${n})`);
const claims = async () => Object.fromEntries((await db.admin<{ holder: string; state: string }[]>`select holder, state from slot_claims where team_id = ${t}`).map((c) => [c.holder, c.state]));

test("a computer's places are counted over every bot on it: an agent waits for a limited bot's, and isn't told whose it is", async () => {
  // `hr` is limited too, and on the computer `web` is on.
  const HR = { machineId: "m1", projectId: "hr" };
  await project(db, t, HR.machineId, HR.projectId);
  await limitBot(db, t, HR, [], false);
  await capped(1);
  await claim("T900", HR, "held", 1);
  const said = await asAda((tx) => change(tx, clock, (board) => [board.acquire("T901", WEB, "work"), false]));
  expect(await claims()).toEqual({ T900: "held", T901: "queued" });
  expect(JSON.stringify(said)).toContain("1 of 1 running on devbox");
  const board = await asAda((tx) => slotState(tx, clock));
  expect(board).toMatchObject({ used: 1, queued: 1, perProject: [{ projectRef: WEB, running: 0, queued: 1 }] });
  const answer = await ada.call("cap_set", { project: { projectRef: WEB, maxAgents: 1 } });
  for (const text of [JSON.stringify([said, board]), await told(answer)]) expect(text).not.toMatch(/"hr"|m1\/hr|T900/);
});

test("a place freed goes to the limited bot's agent that waited first", async () => {
  const HR = { machineId: "m1", projectId: "hr" };
  await project(db, t, HR.machineId, HR.projectId);
  await limitBot(db, t, HR, [], false);
  await capped(1);
  await claim("T900", WEB, "held", 1);
  await claim("T901", HR, "queued", 2);
  await claim("T902", WEB, "queued", 3);
  await asAda((tx) => change(tx, clock, (board) => [undefined, board.release("T900")]));
  expect(await claims()).toEqual({ T901: "held", T902: "queued" });
});

test("a move home refused for want of a place leaves the limited bots hidden for the rest of the call", async () => {
  await capped(1);
  await claim("T900", WEB, "held", 1);
  const task = { taskId: "T901", projectRef: WEB, kind: "write" } as never;
  await claim("T901", WEB, "queued", 2);
  const [found, left] = await asAda(async (tx) => [await homeSlot(tx, clock, task), await tx<{ bot: string }[]>`select project_id as bot from projects`] as const);
  expect(found).not.toBe("free");
  expect(left.map((x) => x.bot)).toEqual(["web"]);
});

test("a skill of the workspace deleted: a limited bot that had turned it off forgets that too", async () => {
  await seed(async (tx) => {
    await tx`insert into skills (machine_id, project_id, name, text, updated_ms) values ('', '', 'pdf', 'x', 1)`;
    await tx`insert into skill_uses (machine_id, project_id, name, off) values ('m2', 'pay', 'pdf', 1)`;
  });
  await asAda((tx) => deleteSkill(tx, t, objects(two.service, t, tx), "global", undefined, "pdf"));
  expect(await db.admin`select name from skill_uses where team_id = ${t}`).toEqual([]);
});

test("an endpoint or the workspace's pick changed: a limited bot's lead is marked to switch too", async () => {
  await lead(PAY, { launched: JSON.stringify({ model: "claude-opus-4-7", reasoning: "low" }) });
  await asAda((tx) => markSwitches({ tx, team: t, service: two.service } as never));
  const [row] = await db.admin<{ marked: boolean }[]>`select switch_candidate is not null or switch_due <> 0 as marked from leads where team_id = ${t} and project_id = 'pay'`;
  expect(row?.marked).toBe(true);
});

test("a model a limited bot picks says it is picked, and not by whom", async () => {
  await seed((tx) => tx`insert into ai_picks (machine_id, project_id, part, model) values ('m2', 'pay', 'agents', 'claude-opus-5-5')`);
  const answer = await ada.call<{ companies: { models: { id: string; pinned?: boolean }[] }[] }>("ai_models_get", {});
  expect(answer.companies.flatMap((c) => c.models).find((m) => m.id === "claude-opus-5-5")?.pinned).toBe(true);
  const off = await ada.call<{ next: string }>("ai_model_set", { model: "claude-opus-5-5", enabled: false });
  expect(off.next).toContain("the picks that name it keep running on it");
  expect(await told([answer, off])).not.toMatch(/pay/);
});

test("a repo a limited bot shares: the bot that takes it merges as the repo's train does", async () => {
  await repo(PAY, 1);
  await repo(WEB, 2);
  await train(PAY);
  await seed((tx) => tx`insert into project_settings (machine_id, project_id, merge_mode) values ('m2', 'pay', 'verify_after') on conflict (team_id, machine_id, project_id) do update set merge_mode = 'verify_after'`);
  await asAda((tx) => adoptSharedMode(tx, clock, WEB));
  expect(await db.admin`select merge_mode as mode from project_settings where team_id = ${t} and project_id = 'web'`).toEqual([{ mode: "verify_after" }]);
  expect(await told(undefined)).not.toContain("pay");
});

test("a folder a limited bot has is in use, without whose it is; a bot of one's own there is found", async () => {
  await seed((tx) => tx`update projects set data = data || jsonb_build_object('workspaceRoot', '/repos/' || project_id)`);
  const taken = (m: string, path: string) => asAda((tx) => takenAt(tx, m, path));
  expect(await taken("m1", "/repos/web")).toBe("web");
  expect(await taken("m1", "/repos/new")).toBeUndefined();
  const refusal = await taken("m2", "/repos/pay").then(() => undefined, (e: Error & { fix?: string }) => e);
  expect([refusal?.message, refusal?.fix]).toEqual(["This folder is already in use.", "Pick another folder."]);
});

test("the workspace's connection changed: a limited bot's chat says so too", async () => {
  await asAda((tx) => say(tx, two.service, { scope: { kind: "global" }, name: "linear", record: {} }, "linear works again"));
  const rows = await db.admin<{ bot: string }[]>`select project_id as bot from chat_activity where team_id = ${t} and label = 'linear works again' and project_id in ('pay', 'web') order by project_id`;
  expect(rows.map((r) => r.bot)).toEqual(["pay", "web"]);
  expect(await told(undefined)).not.toContain("pay");
});

test("a new Google account isn't given the name a limited bot's own server has", async () => {
  await seed(async (tx) => {
    const server = (scope: object, name: string) => ({ scope, name, roles: [], enabled: true, transport: { type: "stdio", command: "example" }, updatedAt: AT });
    await tx`insert into mcp_servers (machine_id, project_id, name, data) values ('', '', 'google', ${server({ kind: "global" }, "google")}::jsonb), ('m2', 'pay', 'google-2', ${server({ kind: "project", ...PAY }, "google-2")}::jsonb)`;
  });
  expect(await asAda((tx) => nameForNew(tx, ADA))).toBe("google-3");
});

test("a further Google account doesn't go on the name of an unfinished sign-in a limited bot's own server has since", async () => {
  await asAda((tx) => starting(tx, two.service, "google", ADA));
  await asAda((tx) => ended(tx, two.service, "google", "cancelled"));
  expect(await asAda((tx) => nameForNew(tx, ADA))).toBe("google");
  await seed((tx) => tx`insert into mcp_servers (machine_id, project_id, name, data) values ('m2', 'pay', 'google', ${{ scope: { kind: "project", ...PAY }, name: "google", roles: [], enabled: true, transport: { type: "stdio", command: "example" }, updatedAt: AT }}::jsonb)`);
  expect(await asAda((tx) => nameForNew(tx, ADA))).toBe("google-2");
});

test("another Google account on a connection: what a limited bot's agent asked for the one before isn't asked of the new one", async () => {
  await seed((tx) => tx`insert into threads (machine_id, project_id, thread_id, last_progress_at, data, tracked) values ('m2', 'pay', 'th-pay', '', '{}', ${{ pending: { toolName: "mcp__google__gmail_send", requestId: "perm-1" } }}::jsonb)`);
  await asAda(async (tx) => {
    await google.begin(tx, { server: "google", sameOnly: false, accountId: "ca_2", authConfigId: "ac_1", link: "", personId: ADA, keyId: "k", startedMs: 0 }, "state");
    expect(await google.settle(tx, "ca_2", "google")).toBe(true);
  });
  expect(await db.admin<{ asked: string[] }[]>`select asked_before as asked from google_accounts where team_id = ${t}`).toEqual([{ asked: ["th-pay/perm-1"] }]);
});

test("the messages a key and an agent sent this minute are counted with those to a limited bot", async () => {
  await seed(async (tx) => {
    for (const [i, r] of [WEB, PAY].entries()) await tx`insert into chat_messages (machine_id, project_id, seq, created_ms, request, data)
      values (${r.machineId}, ${r.projectId}, 1, ${clock.now()}, ${`K-1:r${i}`}, ${{ author: "agent", by: "T9" }}::jsonb)`;
  });
  expect(await asAda((tx) => agentSends(tx, clock, "K-1"))).toBe(2);
  expect(await asAda((tx) => agentSendsBy(tx, clock, "T9"))).toBe(2);
});

test("a limited bot's share link counts among those the workspace holds, and isn't listed to who doesn't see the bot", async () => {
  const link = (r: typeof WEB) => seed((tx) => makeLink(tx, { name: `${t.slice(0, 8)}-${r.projectId}`, machineId: r.machineId, port: 3000, createdBy: { kind: "agent", name: "T9" }, projectRef: r as never, createdMs: 1, expiresMs: clock.now() + 1000 }));
  await link(WEB);
  await link(PAY);
  expect(await asAda((tx) => openCount(tx, clock.now()))).toBe(2);
  expect((await asAda((tx) => openLinks(tx, clock.now()))).map((l) => l.projectRef?.projectId as string)).toEqual(["web"]);
});

test("a computer a limited bot's lead moved off while it was offline runs nobody's agents", async () => {
  await seed((tx) => tx`insert into machines (machine_id, data) values ('m2', '{"machineId":"m2"}'::jsonb) on conflict do nothing`);
  await seed((tx) => tx`insert into lead_moves (machine_id, project_id, session_id, from_thread, last_seen, moved_ms) values ('m2', 'pay', 's', 'th', ${AT}, 1)`);
  expect([...(await asAda(cantRunAgents)).keys()]).toEqual(["m2"]);
});

test("a repo that is gone ends a limited bot's agents in it too, and the answer names only those of bots one sees", async () => {
  for (const [n, r] of [[1, PAY], [2, WEB]] as const) await seed((tx) => tx`insert into tasks (n, machine_id, project_id, workstream_id, state, data)
    values (${n}, ${r.machineId}, ${r.projectId}, 'W1', 'running', ${{ taskId: `T${n}`, projectRef: r, repoId: "R999", state: "running" }}::jsonb)`);
  expect(await asAda(endRemovedRepos)).toEqual(["T2"]);
  expect((await jobs(CANCEL_JOB)).flatMap((j) => j.taskIds as string[]).sort()).toEqual(["T1", "T2"]);
});

test("a card deleted is forgotten by a limited bot that pays with it", async () => {
  await seed((tx) => tx`insert into project_settings (machine_id, project_id, card_ref) values ('m2', 'pay', 'C1')`);
  await asAda((tx) => cardForget(tx, "C1"));
  expect((await db.admin<{ card_ref: string | null }[]>`select card_ref from project_settings where team_id = ${t} and project_id = 'pay'`).map((r) => r.card_ref)).toEqual([null]);
});

test.each(["personal_computer_stop", "personal_computer_disable"] as const)("%s by its person stops a limited bot's command on it too", async (tool) => {
  await seed(async (tx) => {
    await tx`insert into personal_computers (computer_id, person_id, name, platform, pub_key, created_ms) values ('pc_abcdefghij', ${ADA}, 'laptop', 'darwin', 'k', 1)`;
    for (const r of [WEB, PAY]) await tx`insert into personal_computer_runs (handle, computer_id, person_id, bot_machine, project_id, link_id, instance_id, command_summary, timeout_sec, expires_ms)
      values (${`run-${r.projectId}`}, 'pc_abcdefghij', ${ADA}, ${r.machineId}, ${r.projectId}, 1, gen_random_uuid(), 'ls', 60, ${clock.now() + 60_000})`;
  });
  const answer = await ada.call(tool, { computerId: "pc_abcdefghij" });
  expect(await db.admin`select project_id as bot, stopped, stopped_by_person as person from personal_computer_runs where team_id = ${t} order by project_id`).toEqual(["pay", "web"].map((bot) => ({ bot, stopped: true, person: true })));
  expect(await told(answer)).not.toContain("pay");
});

test("a bot's sign-in that becomes the team's takes the place of a limited bot's copy too", async () => {
  const server = (r: typeof WEB, signedInAt: string) => ({ scope: { kind: "project", ...r }, name: "linear", roles: [], enabled: true, transport: { type: "http", url: "https://mcp.example.com/mcp" }, oauth: { status: "connected", signedInAt }, updatedAt: AT });
  await seed(async (tx) => {
    await tx`insert into mcp_servers (machine_id, project_id, name, data) values ('m1', 'web', 'linear', ${server(WEB, "2031-01-02")}::jsonb), ('m2', 'pay', 'linear', ${server(PAY, "2031-01-01")}::jsonb)`;
  });
  const made = await viewing(byPerson(ADA), () => toTeam(two.service, t, { kind: "project", ...WEB } as never, "linear", ADA));
  expect(made?.scope).toEqual({ kind: "global" });
  expect(await db.admin`select machine_id as at, project_id as bot from mcp_servers where team_id = ${t} and name = 'linear'`).toEqual([{ at: "", bot: "" }]);
  expect(await told(made)).not.toContain("pay");
});

test("where Google is connected is told without a limited bot", async () => {
  expect(await told(await ada.call("antigravity_status", {}))).not.toContain("pay");
});

/** `pay` has the repo whose files are in the folder of `m1/files`. */
const shared = (r: typeof WEB, at = { machineId: "m1", projectId: "files" }) => seed((tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key, base)
  values (${r.machineId}, ${r.projectId}, 'shop', ${at.machineId}, ${at.projectId}, ${SHOP}, 'main')`);

test("a folder a limited bot has as its repo isn't free, and a bot that drops the repo isn't told that no bot has it", async () => {
  await project(db, t, "m1", "files");
  await shared(WEB);
  const held = () => asAda((tx) => repos.held(tx, { machineId: "m1", projectId: "files" }));
  const before = await ada.call<{ next: string }>("project_repo_remove", { ...WEB, name: "shop" });
  expect(before.next).toContain("No bot holds it now");
  expect(await held()).toBe(false);
  await shared(WEB);
  await shared(PAY);
  const answer = await ada.call<{ next: string }>("project_repo_remove", { ...WEB, name: "shop" });
  expect(answer.next).not.toContain("No bot holds it now");
  expect(await held()).toBe(true);
  expect(await told(answer)).not.toContain("pay");
});

test("a folder's repo and base are set for the limited bot that has it too", async () => {
  await shared(WEB, WEB);
  await shared(PAY, WEB);
  await asAda(async (tx) => {
    await bindWork(tx, WEB, { repoKey: SHOP, base: "trunk" }, 1);
    await repos.ensureOwn(tx, WEB);
  });
  expect(await db.admin`select project_id as bot, base from repos where team_id = ${t} order by project_id`).toEqual([{ bot: "pay", base: "trunk" }, { bot: "web", base: "trunk" }]);
});

test("a repo is at work on the computer where only a limited bot's lead has it", async () => {
  await shared(PAY, WEB);
  await lead(PAY);
  await seed((tx) => tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, repo_name, node_project_id, workspace_root, updated_ms) values ('m2', 'pay', 'm2', 'shop', 'web', '/w', 1)`);
  expect(await asAda((tx) => worksOn(tx, WEB, "m2"))).toBe(true);
});

test("a red main whose fix is a limited bot's order isn't said to have none", async () => {
  await repo(WEB, 1);
  await train(WEB);
  await seed(async (tx) => {
    await tx`insert into train_main_ci (repo, base, sha, state, failing, read_ms) values ('acme/shop', 'main', 'abc1234', 'red', '["ci"]', 1)`;
    await tx`insert into train_main_red (repo, check_name, sha, since_ms, run_id, job_id, names, confirmed_ms, notified_request) values ('acme/shop', 'ci', 'abc1234', 1, 7, 8, '{}', 2, 'r1')`;
  });
  expect(await asAda((tx) => mainRedLines(tx, WEB))).toEqual([expect.stringContaining("No known fix")]);
  await seed(async (tx) => {
    const [order] = await tx<{ n: string }[]>`select n from workstreams where project_id = 'pay'`;
    await tx`insert into train_fix_orders (repo, check_name, sha, workstream_id, at_ms) values ('acme/shop', 'ci', 'abc1234', ${`W${order!.n}`}, 1)`;
  });
  expect(await asAda((tx) => mainRedLines(tx, WEB))).toEqual([]);
});

test("an item deleted for good goes with what a limited bot's computer has of it", async () => {
  await seed(async (tx) => {
    await tx`insert into vault_items (item_id, kind, scope, label, meta, sealed, key_id, version, created_ms, created_by, updated_ms, updated_by) values ('v1', 'login', 'hub', 'Shop', '{}', '', 'k', 1, 1, 'a', 1, 'a')`;
    for (const r of [WEB, PAY]) await tx`insert into vault_deliveries (item_id, machine_id, target, version, at_ms) values ('v1', ${r.machineId}, ${`project:${r.projectId}`}, 1, 1)`;
  });
  await asAda((tx) => purge(tx, "v1"));
  expect(await db.admin`select target from vault_deliveries where team_id = ${t}`).toEqual([]);
});
