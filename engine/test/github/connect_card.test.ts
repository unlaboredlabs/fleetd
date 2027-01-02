// The chat's Connect GitHub card (src/leads/connects.ts) and what sends a lead to it: a repo fleetd's GitHub App doesn't
// reach waits on the card, which settles once a read of the team's installations reaches it (an install, its Test, a
// repository added on GitHub), and the lead is woken to add that repo. Against the stand-in GitHub.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { ChatMessage, PersonId } from "fleetd/contracts";
import type { Tx } from "../../src/area.ts";
import { add, ensure } from "../../src/chat/messages.ts";
import { ports as chatPorts } from "../../src/chat/ports.ts";
import { type Deps, reaches, readRows, testApp } from "../../src/github/app.ts";
import { githubArea } from "../../src/github/area.ts";
import { createRepo } from "../../src/github/create.ts";
import type { Instance } from "../../src/instance.ts";
import { connectsLanded } from "../../src/leads/connects.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { byPerson, viewing } from "../../src/viewer.ts";
import { BASE_DOMAIN, database, instance, limitBot, project, team, type TestDb, stopWith } from "../harness.ts";
import { bound, type StandIn, standIn, deliverWebhook } from "./standin.ts";

let now = Date.UTC(2031, 4, 6, 12, 0);
const clock = { now: () => now };
const bot = (projectId: string) => ({ machineId: "m1", projectId });

let db: TestDb;
let gh: StandIn;
let one: Instance;
let deps: Deps;
let a: string;

const as = <T>(work: (tx: Tx) => Promise<T>): Promise<T> => one.service.db.transaction(a, work) as Promise<T>;
/** The bot asks for GitHub in its chat, for `repo` or for any. */
const asks = (projectId: string, repo?: string): Promise<ChatMessage> =>
  as(async (tx) => {
    await ensure(tx, clock, bot(projectId), async () => []);
    const card = JSON.stringify({ v: 1, kind: "ask", connect: "github", ...(repo ? { repo } : {}), question: "To fix the login page" });
    return (await add(tx, clock, bot(projectId), { author: "lead", text: `I need GitHub.\n\n\`\`\`fleetd-block\n${card}\n\`\`\`` }, chatPorts(one.service).attachments)).message;
  });
async function settled({ messageId }: ChatMessage): Promise<boolean> {
  const [row] = await db.admin<{ data: ChatMessage }[]>`select data from chat_messages where data ->> 'messageId' = ${messageId}`;
  const part = row?.data.parts?.find((p) => p.block?.kind === "ask");
  return part?.connected === true && part.dismissed === true;
}
/** What woke each bot's lead since the last look. */
const woken = async () =>
  (await db.admin<{ project_id: string; text: string }[]>`delete from lead_triggers where not quiet returning project_id, trigger ->> 'text' as text`).map((r) => `${r.project_id} ${r.text.split(". ")[0]}`).sort();
const deliver = async (event: string, payload: unknown) => (await deliverWebhook(one.httpPort, event, payload, gh.sign)).status;

beforeAll(async () => {
  db = await database();
  gh = standIn();
  deps = { endpoints: { api: gh.url, web: gh.url }, sealing: { seal, open }, sleep: async () => {}, app: gh.app };
  one = await instance(db, "one", { clock, areas: [githubArea(deps)] });
  a = await team(db, "a");
  for (const p of ["p1", "p2", "p3"]) await project(db, a, "m1", p);
});
beforeEach(async () => {
  now += 60_000;
  gh.installs = [{ id: 21, account: "acme", all: false, repos: ["acme/web"] }];
  for (const table of ["github_install_teams", "github_installations", "repos", "chat_messages", "lead_triggers"]) await db.admin.unsafe(`delete from ${table}`);
});
afterAll(() => stopWith(() => gh.stop(), db, one));

test("once GitHub reaches the repo its card settles and its lead is told to add it; another repo's stays until it is added on GitHub", async () => {
  const [web, any, api] = [await asks("p1", "Acme/Web"), await asks("p2"), await asks("p3", "acme/api")];
  await bound(db.admin, a, { id: 21, account: "acme" });
  await testApp(deps, one.service, a);
  expect([await settled(web), await settled(any), await settled(api)]).toEqual([true, true, false]);
  expect(await woken()).toEqual(["p1 - GitHub is connected and reaches Acme/Web", "p2 - GitHub is connected"]);
  // Read again with nothing new: nobody is woken again.
  await testApp(deps, one.service, a);
  expect(await woken()).toEqual([]);
  // The person picks acme/api on GitHub's page: GitHub says so, and it is read at once.
  gh.installs = [{ id: 21, account: "acme", all: false, repos: ["acme/web", "acme/api"] }];
  expect(await deliver("installation_repositories", { action: "added", installation: { id: 21 } })).toBe(204);
  expect(await settled(api)).toBe(true);
  expect(await woken()).toEqual(["p3 - GitHub is connected and reaches acme/api"]);
});

test("a limited bot's card settles too when whoever connects GitHub isn't on that bot", async () => {
  const cards = [await asks("p1", "acme/web"), await asks("p2", "acme/web")];
  await limitBot(db, a, bot("p2"), []);
  try {
    await bound(db.admin, a, { id: 21, account: "acme" });
    await viewing(byPerson("bob" as PersonId), () => testApp(deps, one.service, a));
    // fleetd's own next read finds nothing new.
    await testApp(deps, one.service, a);
    expect(await Promise.all(cards.map(settled))).toEqual([true, true]);
    expect(await woken()).toEqual(["p1 - GitHub is connected and reaches acme/web", "p2 - GitHub is connected and reaches acme/web"]);
  } finally {
    await limitBot(db, a, bot("p2"));
  }
});

test("an installation with no repository picked yet is GitHub connected, for a card that names none", async () => {
  gh.installs = [{ id: 21, account: "acme", all: false, repos: [] }];
  const [any, web] = [await asks("p1"), await asks("p2", "acme/web")];
  await bound(db.admin, a, { id: 21, account: "acme" });
  await testApp(deps, one.service, a);
  expect([await settled(any), await settled(web)]).toEqual([true, false]);
  expect(await woken()).toEqual(["p1 - GitHub is connected"]);
});

test("a card for a repo of a suspended installation settles once GitHub says it is back", async () => {
  await bound(db.admin, a, { id: 21, account: "acme" });
  await testApp(deps, one.service, a);
  expect(await deliver("installation", { action: "suspend", installation: { id: 21 } })).toBe(204);
  const web = await asks("p1", "acme/web");
  await as((tx) => connectsLanded(tx, one.service, bot("p1"), web));
  expect(await settled(web)).toBe(false);
  expect(await deliver("installation", { action: "unsuspend", installation: { id: 21 } })).toBe(204);
  expect(await settled(web)).toBe(true);
  expect(await woken()).toEqual(["p1 - GitHub is connected and reaches acme/web"]);
});

test("a repository added on GitHub settles its card though the last read just failed", async () => {
  await bound(db.admin, a, { id: 21, account: "acme" });
  const api = await asks("p1", "acme/api");
  gh.failNext = [{ status: 422 }];
  await readRows(deps, one.service, a);
  gh.failNext = [];
  expect((await db.admin`select 1 from github_installations where failed_ms is not null`).length).toBe(1);
  gh.installs = [{ id: 21, account: "acme", all: false, repos: ["acme/api"] }];
  expect(await deliver("installation_repositories", { action: "added", installation: { id: 21 } })).toBe(204);
  expect(await settled(api)).toBe(true);
});

test("a repository added on GitHub while an older read is under way settles its card, and the older read doesn't take it back", async () => {
  await bound(db.admin, a, { id: 21, account: "acme" });
  const api = await asks("p1", "acme/api");
  const [listed, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  gh.holdRepos = () => (listed.resolve(), release.promise);
  const older = readRows(deps, one.service, a);
  await listed.promise;
  now += 1000;
  gh.installs = [{ id: 21, account: "acme", all: false, repos: ["acme/web", "acme/api"] }];
  const delivered = deliver("installation_repositories", { action: "added", installation: { id: 21 } });
  // Without a read of its own the delivery would wait for the older one.
  const first = await Promise.race([delivered, Bun.sleep(3000).then(() => "waits for the older read")]);
  release.resolve();
  await Promise.all([older, delivered]);
  expect(first).toBe(204);
  expect(await settled(api)).toBe(true);
  expect(await as((tx) => reaches(tx, "acme/api"))).toBe(true);
});

test("an older read waits for a newer one still being kept, and doesn't overwrite it", async () => {
  await bound(db.admin, a, { id: 21, account: "acme" });
  const [listed, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  gh.holdRepos = () => (listed.resolve(), release.promise);
  const older = readRows(deps, one.service, a);
  await listed.promise;
  await db.admin.begin(async (tx) => {
    await tx`update github_installations set repos = '["acme/web", "acme/api"]'::jsonb, read_ms = ${now + 1000} where installation_id = 21`;
    release.resolve();
    // Committed only once the older read stands at the row.
    const waits = async () => (await db.admin`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`).length > 0;
    for (let i = 0; i < 200 && !(await waits()); i++) await Bun.sleep(25);
    expect(await waits()).toBe(true);
  });
  await older;
  expect(await as((tx) => reaches(tx, "acme/api"))).toBe(true);
});

test("a card for a repo GitHub reaches already settles as it lands, and one for a repo the bot has wakes nobody", async () => {
  await bound(db.admin, a, { id: 21, account: "acme" });
  await testApp(deps, one.service, a);
  const [first, had] = [await asks("p1", "acme/web"), await asks("p2", "acme/web")];
  await as((tx) => tx`insert into repos (team_id, machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key, base) values (${a}, 'm1', 'p2', 'web', 'm1', 'p2', 'github.com/acme/web', 'main')`);
  await as((tx) => connectsLanded(tx, one.service, bot("p1"), first));
  await as((tx) => connectsLanded(tx, one.service, bot("p2"), had));
  expect([await settled(first), await settled(had)]).toEqual([true, true]);
  expect(await woken()).toEqual(["p1 - GitHub is connected and reaches acme/web"]);
});

test("a repo to be made with no GitHub connected: the lead is given the card, not a way through Settings", async () => {
  const refused = (await createRepo(deps, one.service, a, { name: "mail", private: true }).catch((e: unknown) => e)) as { message: string; fix: string };
  expect(refused.message).toBe("GitHub isn't connected for this workspace.");
  expect(refused.fix).toContain('"kind":"ask","connect":"github"');
  expect(refused.fix).not.toContain("›");
});
