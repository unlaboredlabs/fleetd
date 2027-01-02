// Two bots on one GitHub repo share its merge train, so its merge mode: a person's pick on one
// sets every bot sharing one of its repos, each told; the settings say who shares it and the train's mode; a held
// checkout and an archived bot share nothing. Through `/mcp` of two instances, with rows as the adds leave them.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ProjectSettingsSetOutput } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { leadCalls } from "../../src/projects/calls.ts";
import type { Seams } from "../../src/projects/seams.ts";
import { mergeModeOf } from "../../src/projects/store.ts";
import { verifying } from "../../src/train/lanes.ts";
import { byBot, bySystem, viewing } from "../../src/viewer.ts";
import { key, limitBot, mcpClient, project, type TestDb, team, stopCluster, startTeamPair } from "../harness.ts";
import { turn as leadTurn } from "../leads/turn.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };

type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let person: Client;
const SHOP = "github.com/acme/shop";
const at = (projectId: string) => ({ machineId: "m1", projectId });

/** A repo of `bot` whose files are `checkout`'s, bound to `key`. */
const repo = (bot: string, name: string, checkout: string, repoKey: string | null) =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key, base)
      values ('m1', ${bot}, ${name}, 'm1', ${checkout}, ${repoKey}, 'main')`;
  });

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  person = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "desk", { role: "admin", human: true }));
  // web's own folder is acme/shop; app holds its own copy (the checkout co); old was on it too, and is archived.
  for (const p of ["web", "app", "co", "old", "docs"]) await project(db, a, "m1", p);
  await repo("web", "shop", "web", SHOP);
  await repo("co", "shop", "co", SHOP);
  await repo("app", "shop", "co", SHOP);
  await repo("old", "shop", "old", SHOP);
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${a}, 'm1', 'old', 1)`;
  // docs is on another repo: never a sharer.
  await repo("docs", "docs", "docs", "github.com/acme/docs");
});
afterAll(() => stopCluster(db, one, two));

const mode = async (p: string) => (await db.admin<{ merge_mode: string | null }[]>`select merge_mode from project_settings where team_id = ${a} and project_id = ${p}`)[0]?.merge_mode ?? null;
/** Whether the repo's one train merges first, then verifies. */
const trainVerifies = () => viewing(bySystem("the test looks at the train"), () => one.service.db.transaction(a, (tx) => verifying(tx, { mergeMode: mergeModeOf }, "acme/shop")));
const told = async () => (await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${a} and type = 'project.settings' order by seq`).map((e) => e.summary);

test("a person's pick of how it merges sets every bot sharing the repo, and tells each", async () => {
  const before = (await told()).length;
  const set = await person.call<ProjectSettingsSetOutput>("project_settings_set", { ...at("app"), mergeMode: "verify_after" });
  expect(set.settings.mergeShared).toEqual({ bots: ["web"], mode: "verify_after" });
  expect([await mode("app"), await mode("web"), await mode("old"), await mode("docs")]).toEqual(["verify_after", "verify_after", null, null]);
  expect((await told()).slice(before)).toEqual(["app's PRs merge, then verify now", "web's PRs merge, then verify now"]);
  await person.call<ProjectSettingsSetOutput>("project_settings_set", { ...at("web"), mergeMode: "test_first" });
  expect([await mode("app"), await mode("web")]).toEqual([null, null]);
});

test("a limited bot sharing the repo goes the same way, and whoever set it, not on that bot, learns nothing of it", async () => {
  await project(db, a, "m1", "pay");
  await repo("pay", "shop", "pay", SHOP);
  await limitBot(db, a, at("pay"), []);
  // The repo's train is bound to the limited bot, and goes by its setting.
  await db.admin`insert into trains (team_id, repo, machine_id, project_id, watch_since_ms) values (${a}, 'acme/shop', 'm1', 'pay', 0)`;
  const before = (await told()).length;
  const cursor = (await db.admin<{ seq: number }[]>`select coalesce(max(seq), 0)::int as seq from events where team_id = ${a}`)[0]!.seq;
  const set = await person.call<ProjectSettingsSetOutput>("project_settings_set", { ...at("web"), mergeMode: "verify_after" });
  expect([await mode("web"), await mode("app"), await mode("pay")]).toEqual(["verify_after", "verify_after", "verify_after"]);
  expect(await trainVerifies()).toBe(true);
  expect((await told()).slice(before).sort()).toEqual(["app", "pay", "web"].map((bot) => `${bot}'s PRs merge, then verify now`));
  expect(set.settings.mergeShared).toEqual({ bots: ["app"], mode: "verify_after" });
  const seen = JSON.stringify([set, await person.call("events_wait", { cursor, timeoutSec: 1 })]);
  expect(seen).toContain("web's PRs merge, then verify now");
  expect(seen).not.toContain("pay");
});

test("a lead making it stricter reaches the limited bot sharing the repo, and its train", async () => {
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_ada', 'Ada', 'admin', 1)`;
  await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${a}, 'm1', 'web', 'lead-thread', '', 0)`;
  await one.service.db.transaction(a, (tx) => leadTurn(tx, at("web"), "lead-thread", { kind: "steer", personId: "p_ada" }));
  const lead = { threadId: "lead-thread", projectRef: at("web"), by: "lead:m1/web", agent: { kind: "lead" as const } };
  const setup = leadCalls({} as Seams).project_setup!;
  const payVerifies = () => db.admin`insert into project_settings (team_id, machine_id, project_id, merge_mode) values (${a}, 'm1', 'pay', 'verify_after')
    on conflict (team_id, machine_id, project_id) do update set merge_mode = excluded.merge_mode`;
  await payVerifies();
  expect(await trainVerifies()).toBe(true);
  const stricter = () => viewing(byBot(at("web")), () => setup(one.service, a, lead, { op: "project_setup", mergeMode: "test_first" } as never));
  const answer = await stricter();
  expect([await mode("web"), await mode("app"), await mode("pay")]).toEqual([null, null, null]);
  expect(await trainVerifies()).toBe(false);
  expect(JSON.stringify(answer)).not.toContain("pay");
  // Sent again, the lead's refusal and the person's answer are the same whether or not the limited bot differs.
  const picks = () => person.call<ProjectSettingsSetOutput>("project_settings_set", { ...at("web"), mergeMode: "test_first" });
  const again = async () => [await stricter().catch(String), await picks()];
  const same = await again();
  expect(same[0]).toContain("Nothing to make stricter");
  await payVerifies();
  expect(await again()).toEqual(same);
});
