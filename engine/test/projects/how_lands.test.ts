// How a repo's changes land, through `/mcp` of two instances (src/train/how_lands.ts): an admin's choice per repo, kept for
// every bot with it and told to each; refused for a repo whose host rules it out; read again beside the settings' answer.
// While it isn't offered the settings say and do nothing of it.
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { ProjectSettings, RepoLanding } from "fleetd/contracts";
import type { LandingFacts } from "fleetd/hub/train/how_lands";
import type { Instance } from "../../src/instance.ts";
import { choice, howLands, KEPT_MS } from "../../src/train/how_lands.ts";
import { key, limitBot, mcpClient, project, type TestDb, stopCluster, startTeamPair } from "../harness.ts";
import { until } from "../link/fixtures.ts";

let ms = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => ms };
type Client = Awaited<ReturnType<typeof mcpClient>>;
type Answer = { settings?: ProjectSettings; next?: string; refused?: { code: string; message: string; fix?: string } };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let ada: Client;
let mia: Client;
let script: Client;
const at = (projectId: string) => ({ machineId: "m1", projectId });
const FREE: LandingFacts = { base: "main", rules: [], landRules: [], archived: false, files: [[".github/workflows/ci.yml", "on: push\njobs:\n  test:\n    runs-on: x\n"]], required: [] };
const NEEDS_PR: LandingFacts = { ...FREE, rules: [{ type: "pull_request", ruleset_id: 7 }] };
/** What GitHub says of every repo, and which were asked. */
let facts: LandingFacts | Error = FREE;
let looks: string[] = [];

async function personWith(id: string, name: string, role: string): Promise<Client> {
  const secret = `fld_${randomBytes(16).toString("hex")}`;
  const hash = createHash("sha256").update(secret).digest("hex");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, ${id}, ${name}, ${role}, 1)`;
  await db.admin`insert into agent_keys (team_id, key_id, hash, prefix, name, grants, created_ms, kind, person_id)
    values (${a}, ${`K-${id}`}, ${hash}, ${secret.slice(0, 8)}, ${`${name}'s laptop`}, ${JSON.stringify([{ role: "admin", machines: "*" }])}, 0, 'human', ${id})`;
  return await mcpClient([one.httpPort, two.httpPort], "a", secret);
}
const repo = (bot: string, name: string, repoKey: string, checkout = bot) =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key, base)
      values ('m1', ${bot}, ${name}, 'm1', ${checkout}, ${repoKey}, 'main')`;
  });

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  for (const p of ["web", "co", "app", "old", "docs", "cafe"]) await project(db, a, "m1", p);
  await repo("web", "shop", "github.com/Acme/Shop");
  // web's second repo, whose files are the checkout co's.
  await repo("co", "site", "github.com/acme/site");
  await repo("web", "site", "github.com/acme/site", "co");
  await repo("app", "shop", "github.com/acme/shop");
  await repo("old", "shop", "github.com/acme/shop");
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${a}, 'm1', 'old', 1)`;
  await repo("docs", "docs", "github.com/acme/docs");
  await repo("cafe", "tea", "git.cafe/acme/tea");
  ada = await personWith("p_ada", "Ada", "admin");
  mia = await personWith("p_mia", "Mia", "member");
  script = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "script", { role: "admin" }));
  for (const at of [one, two]) {
    choice(at.service).reads = {
      facts: async (_service, _team, name) => {
        looks.push(name);
        if (facts instanceof Error) throw facts;
        return facts;
      },
    };
  }
});
afterAll(() => stopCluster(db, one, two));
beforeEach(async () => {
  for (const at of [one, two]) {
    await Promise.all(choice(at.service).looking.values());
    choice(at.service).offered = true;
  }
  await db.admin`delete from repo_landing where team_id = ${a}`;
  await db.admin`delete from events where team_id = ${a} and type = 'project.settings'`;
  await db.admin`delete from audit_log where team_id = ${a}`;
  [facts, looks] = [FREE, []];
});

const set = (who: Client, bot: string, name: string, how: string) => who.call<Answer>("project_settings_set", { ...at(bot), landing: { repo: name, how } });
const shown = async (who: Client, bot: string): Promise<RepoLanding[] | undefined> => (await who.call<Answer>("project_settings_get", at(bot))).settings!.landing;
const kept = (name: string) => one.service.db.transaction(a, (tx) => howLands(tx, name));
const told = async () => (await db.admin<{ project_id: string; summary: string }[]>`select project_id, data ->> 'summary' as summary from events where team_id = ${a} and type = 'project.settings' order by seq`).map((e) => `${e.project_id}: ${e.summary}`);
/** The settings once the look begun beside them is kept. */
const looked = async (who: Client, bot: string) => {
  await shown(who, bot);
  for (const at of [one, two]) await Promise.all(choice(at.service).looking.values());
  return (await shown(who, bot))!;
};

test("while it isn't offered the settings say nothing of it, no host is asked and a choice is refused", async () => {
  for (const at of [one, two]) choice(at.service).offered = false;
  expect(await shown(ada, "web")).toBeUndefined();
  expect((await set(ada, "web", "acme/shop", "fleetd")).refused?.message).toBe("How changes land can't be chosen yet.");
  expect([looks, await kept("acme/shop"), await told()]).toEqual([[], "pull_requests", []]);
});

test("an admin's choice holds for the one repo and every live bot with it, each told, with their name in the log", async () => {
  expect(await looked(ada, "web")).toEqual([
    { repo: "acme/shop", how: "pull_requests", canSet: true, sharedWith: ["app"] },
    { repo: "acme/site", how: "pull_requests", canSet: true },
  ]);
  await db.admin`delete from events where team_id = ${a} and type = 'project.settings'`;
  const done = await set(ada, "web", "Acme/Shop", "fleetd");
  expect(done.next).toBe("New changes of acme/shop land in fleetd from now on, without pull requests. Those under way end as they began, and pull requests from people outside land as before.");
  const by = { at: new Date(ms).toISOString(), by: { personId: "p_ada", name: "Ada" } };
  expect(done.settings!.landing![0]).toEqual({ repo: "acme/shop", how: "fleetd", canSet: true, set: by, sharedWith: ["app"] });
  expect(await shown(ada, "app")).toEqual([{ repo: "acme/shop", how: "fleetd", canSet: true, set: by, sharedWith: ["web"] }]);
  // A bot with a repo of each kind.
  expect([await kept("acme/shop"), await kept("acme/site"), await kept("acme/docs")]).toEqual(["fleetd", "pull_requests", "pull_requests"]);
  expect((await told()).sort()).toEqual(["app: acme/shop's changes land without pull requests now", "web: acme/shop's changes land without pull requests now"]);
  const [line] = await db.admin`select actor_name, outcome, summary from audit_log where team_id = ${a}`;
  expect(line).toMatchObject({ actor_name: "Ada", outcome: "ok", summary: expect.stringContaining("Acme/Shop's changes to land in fleetd, without pull requests") });
  // The same again changes and tells nothing; back is always allowed, though GitHub can't be read.
  await set(ada, "app", "acme/shop", "fleetd");
  expect(await told()).toHaveLength(2);
  facts = new Error("down");
  expect((await set(ada, "app", "acme/shop", "pull_requests")).next).toBe("New changes of acme/shop land through pull requests from now on. Those under way end as they began.");
  expect(await kept("acme/shop")).toBe("pull_requests");
});

test("a limited bot with the repo is told too, and whoever set it, not on that bot, isn't shown it", async () => {
  await limitBot(db, a, at("app"), []);
  try {
    const done = await set(ada, "web", "acme/shop", "fleetd");
    expect(done.settings!.landing![0]!.sharedWith).toBeUndefined();
    // A look at web's other repo may end meanwhile, with a line of its own.
    const shop = (await told()).filter((line) => line.includes("acme/shop"));
    expect(shop.sort()).toEqual(["app: acme/shop's changes land without pull requests now", "web: acme/shop's changes land without pull requests now"]);
  } finally {
    await limitBot(db, a, at("app"));
  }
});

test("nobody but an owner or admin in person sets it", async () => {
  expect((await set(mia, "web", "acme/shop", "fleetd")).refused).toMatchObject({ code: "forbidden", message: "Only the workspace's owners and admins can change who merges a bot's PRs." });
  expect((await shown(mia, "web"))!.map((r) => r.canSet)).toEqual([false, false]);
  expect((await set(script, "web", "acme/shop", "fleetd")).refused?.code).toBe("forbidden");
  const readOnly = await mcpClient([one.httpPort], "a", await key(db, a, "read-only", { role: "read", human: true, person: "p_ada" }));
  expect((await shown(readOnly, "web"))![0]!.canSet).toBe(false);
  expect(await kept("acme/shop")).toBe("pull_requests");
});

test("a repo the bot doesn't have is refused, one whose rules need pull requests stays on them", async () => {
  expect((await set(ada, "web", "acme/docs", "fleetd")).refused?.message).toBe("acme/docs is not one of this bot's repos.");
  facts = NEEDS_PR;
  const line = "GitHub's rules for main only accept pull requests. An admin of the repo can change that on GitHub.";
  expect((await set(ada, "web", "acme/shop", "fleetd")).refused?.message).toBe(line);
  expect((await shown(ada, "web"))![0]).toMatchObject({ how: "pull_requests", cant: { why: "rule_needs_pr", line } });
  facts = new Error("down");
  expect((await set(ada, "web", "acme/site", "fleetd")).refused?.message).toBe("GitHub couldn't be read just now. Try again in a minute.");
  expect([await kept("acme/shop"), await kept("acme/site")]).toEqual(["pull_requests", "pull_requests"]);
});

test("a look is taken again after ten minutes, beside the answer, and tells the apps only when the words change", async () => {
  await set(ada, "docs", "acme/docs", "fleetd");
  await db.admin`delete from events where team_id = ${a} and type = 'project.settings'`;
  looks = [];
  await looked(ada, "docs");
  expect(looks).toEqual([]);
  ms += KEPT_MS;
  await looked(ada, "docs");
  expect([looks, await told()]).toEqual([["acme/docs"], []]);
  ms += KEPT_MS;
  facts = NEEDS_PR;
  // The answer doesn't wait for GitHub; the next one has what it said, and the choice stays the person's.
  expect((await shown(ada, "docs"))![0]!.cant).toBeUndefined();
  await until(async () => (await told()).length === 1, "the apps told");
  expect((await shown(ada, "docs"))![0]).toMatchObject({ how: "fleetd", cant: { why: "rule_needs_pr" } });
  // A look that fails keeps the last one.
  ms += KEPT_MS;
  facts = new Error("down");
  expect((await looked(ada, "docs"))[0]).toMatchObject({ cant: { why: "rule_needs_pr" } });
});

test("a repo on a host where fleetd can't be the only writer isn't offered it", async () => {
  const [tea] = (await shown(ada, "cafe"))!;
  expect(tea).toMatchObject({ how: "pull_requests", cant: { why: "host" } });
  expect((await set(ada, "cafe", tea!.repo, "fleetd")).refused?.message).toBe(tea!.cant!.line);
  expect(looks).toEqual([]);
});
