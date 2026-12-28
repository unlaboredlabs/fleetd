// Who merges a bot's PRs, and its risk rules, through `/mcp` of two instances (the hub's who_merges.test.ts): a bot
// made now is one whose people merge them; only a person's key changes that or the rules, through project_settings_set
// or project_set; rules that aren't a glob or a named kind are refused; the defaults are kept as none.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ProjectGetOutput, ProjectSetOutput, ProjectSettingsSetOutput } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { STEP_JOB } from "../../src/train/merge.ts";
import { instance, key, mcpClient, project, type TestDb, stopCluster, startTeamPair } from "../harness.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };

type Refused = { refused?: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let person: Client;
let agent: Client;
const r = { machineId: "m1", projectId: "p1" };

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  const ports = [one.httpPort, two.httpPort];
  person = await mcpClient(ports, "a", await key(db, a, "desk", { role: "admin", human: true }));
  agent = await mcpClient(ports, "a", await key(db, a, "lead", { role: "admin" }));
  await project(db, a, "m1", "p1");
});
afterAll(() => stopCluster(db, one, two));

/** The bot as the apps' list shows it. */
const summary = async () => (await person.call<ProjectGetOutput>("project_get", {})).projects?.find((p) => p.projectId === r.projectId);
const kept = async () => (await db.admin<{ merges: string | null; merge_rules: string | null }[]>`select merges, merge_rules from project_settings where team_id = ${a} and project_id = 'p1'`)[0];

test("only a person's key picks who merges, on either instance; the summary says it, and an agent is refused", async () => {
  const refused = await agent.call<Refused>("project_settings_set", { ...r, merges: "fleetd" });
  expect(refused.refused).toMatchObject({ code: "forbidden", message: "Only a person picks who merges a bot's PRs." });
  expect((await agent.call<Refused>("project_set", { ...r, merges: "fleetd" })).refused?.code).toBe("forbidden");
  expect((await summary())?.merges).toBe("people");
  const set = await person.call<ProjectSettingsSetOutput>("project_settings_set", { ...r, merges: "fleetd" });
  expect(set.next).toBe("The merge train merges each of its PRs once it is reviewed and green; one with the `hold` label waits for a person.");
  expect((await summary())?.merges).toBe("fleetd");
  expect((await kept())?.merges).toBe("fleetd");
  // Back to people through project_set: kept as none, the default.
  const back = await person.call<ProjectSetOutput>("project_set", { ...r, merges: "people" });
  expect(back.next).toContain("merges one itself only when every file matches its merges-itself rules");
  expect((await summary())?.merges).toBe("people");
  expect((await kept())?.merges).toBeNull();
  // Each change tells every app.
  const told = await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${a} and type = 'project.settings' order by seq`;
  expect(told.map((e) => e.summary)).toEqual(["fleetd merges p1's PRs now", "People merge p1's PRs now"]);
  // Its lead hears each change at once, quietly, as the hub tells it: it never says the old one again.
  const woken = await db.admin<{ text: string; quiet: boolean }[]>`select trigger ->> 'text' as text, quiet from lead_triggers where team_id = ${a} and project_id = 'p1' order by at_ms, n`;
  expect(woken.map((w) => [w.quiet, w.text.split(":")[0]])).toEqual([
    [true, "desk set Who merges to fleetd"],
    [true, "desk set Who merges to people"],
  ]);
  expect(woken[0]?.text).toContain("What you said earlier about people merging this bot's PRs no longer holds");
});

// A PR reviewed and waiting for a person must not sit idle after Who merges is
// switched to fleetd: switching steps its repo's train right away.
test("a change of who merges, or of the rules, steps the train at once on each repo where the bot has a PR in line", async () => {
  await db.admin`insert into changes (team_id, n, repo, pr_number, state, machine_id, project_id, train_order, data)
    values (${a}, 9001, 'acme/shop', 17, 'ready', 'm1', 'p1', 1, ${{ changeId: "X9001", repo: "acme/shop", prNumber: 17, state: "ready" }}::jsonb),
           (${a}, 9002, 'acme/old', 3, 'merged', 'm1', 'p1', 1, ${{ changeId: "X9002", repo: "acme/old", prNumber: 3, state: "merged" }}::jsonb)`;
  const steps = async () =>
    (await db.admin<{ repo: string }[]>`select data ->> 'repo' as repo from jobs where team_id = ${a} and kind = ${STEP_JOB} order by repo`).map((x) => x.repo);
  await db.admin`delete from jobs where team_id = ${a} and kind = ${STEP_JOB}`;
  await person.call<ProjectSettingsSetOutput>("project_settings_set", { ...r, merges: "fleetd" });
  expect(await steps()).toEqual(["acme/shop"]);
  await db.admin`delete from jobs where team_id = ${a} and kind = ${STEP_JOB}`;
  await person.call<ProjectSettingsSetOutput>("project_settings_set", { ...r, mergeRules: { itself: ["docs/**"], person: [] } });
  expect(await steps()).toEqual(["acme/shop"]);
  await person.call<ProjectSetOutput>("project_set", { ...r, merges: "people" });
  await db.admin`delete from changes where team_id = ${a} and n in (9001, 9002)`;
});
