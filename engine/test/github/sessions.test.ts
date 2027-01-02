// An order's agents on GitHub, on two instances against the stand-in GitHub: a writer whose starter never connected
// working as the App, the token handed at launch (their own, or the App's), sealed to the checkout machine's
// box key, the sweep that renews it from either instance, and taking it back. The delivery to a machine and the
// order's variables are stand-ins here (./ports.ts names whose they are); what they were handed is opened with the
// machine's own key.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import type { ProjectRef } from "fleetd/contracts";
import { BLOCKED_TOKEN, TOKEN_PENDING, UNRENEWED_TOKEN } from "fleetd/hub/github_app/session_rules";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import type { RepoAccess } from "fleetd/shared/repo_access";
import { openSealed, publicKeyOf } from "fleetd/shared/sealed_box_core";
import type { Deps } from "../../src/github/app.ts";
import { githubArea } from "../../src/github/area.ts";
import { record } from "../../src/github/handed.ts";
import { userToken } from "../../src/github/people.ts";
import { removePerson } from "../../src/people/store.ts";
import type { OrderEnvRow, Ports } from "../../src/github/ports.ts";
import { LEAD_CALLS as GITHUB_CALLS, renewCall } from "../../src/github/lead_calls.ts";
import { OPS } from "../../src/leads/calls.ts";
import { deliverAtLaunch, drainPasses, keptAll, refusal, renew, renewNow, TOKENS_JOB } from "../../src/github/sessions.ts";
import type { Instance } from "../../src/instance.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { byBot, viewing } from "../../src/viewer.ts";
import { database, instance, limitBot, mcpClient, project, type TestDb, team, stopWith } from "../harness.ts";

import { bound, type StandIn, standIn, githubPerson } from "./standin.ts";

let now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };
const VERIFIER = "v".repeat(43);
const CALLBACK = "http://127.0.0.1:43124/github/callback";

let db: TestDb;
let gh: StandIn;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let owner: Awaited<ReturnType<typeof mcpClient>>;
let deps: Deps;
let order: { projectRef: ProjectRef; workstreamId: string };
let nobodys: { projectRef: ProjectRef; workstreamId: string };
/** A removed person's order, and one GitHub refused a token at launch. */
let theirs: { projectRef: ProjectRef; workstreamId: string };
let other: { projectRef: ProjectRef; workstreamId: string };
/** The checkout machine's own box key: what a node opens its secrets with. */
const machineSecret = new Uint8Array(randomBytes(32));

/** What the stand-in node was handed, opened with its key, and the order's variables as recorded. */
const handed: { machineId: string; sink: string; token: string }[] = [];
const env = new Map<string, OrderEnvRow>();
const dropped: string[] = [];
const envKey = (r: ProjectRef, o: string) => `${r.machineId}/${r.projectId}/${o}`;
/** Set, the next delivery is kept by the node at once and its answer waits for it. */
let holdAnswer: (() => Promise<void>) | undefined;
/** Whether fleetd itself keeps the machine's variables (RUNNER_ID's). */
let keptHere = false;
const ports: Ports = {
  deliverSecret: async (_service, _team, machineId, input) => {
    const plain = openSealed(machineSecret, new Uint8Array(Buffer.from(input.sealed, "base64")));
    if (!plain) return { error: "not sealed to this node" };
    const token = new TextDecoder().decode(plain);
    handed.push({ machineId, sink: input.sink, token });
    const hold = holdAnswer;
    holdAnswer = undefined;
    await hold?.();
    // As every node answers it: 8 hex of the value's SHA-256.
    return { fingerprint: fingerprintOf(token) };
  },
  dropOrderEnv: async (_service, _team, r, o, name) => {
    dropped.push(`${envKey(r, o)}/${name}`);
  },
  orderEnv: {
    keptHere: async () => keptHere,
    list: async (_tx, r, o) => [...env.entries()].filter(([k]) => k.startsWith(`${envKey(r, o)}/`)).map(([, v]) => v),
    save: async (_tx, r, o, row) => void env.set(`${envKey(r, o)}/${row.name}`, row),
    forgetOne: async (_tx, r, o, name) => void env.delete(`${envKey(r, o)}/${name}`),
  },
};
const last = () => handed.at(-1);

/** A promise and what settles it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}
/** The last token an order's agents were handed. */
const of = (o: { workstreamId: string }) => handed.filter((h) => h.sink === `order:m1:${o.workstreamId}`).at(-1)?.token;

const person = async (teamId: string, teamName: string, personId: string, role: "owner" | "member") => (await githubPerson(db, [one.httpPort, two.httpPort], teamId, teamName, personId, { name: personId === "p_aaaaaaaa" ? "Ada" : "Bo", role, createdMs: now })).client;

/** As the team, past row security: the rows the other areas keep. */
const asTeam = (teamId: string, work: (tx: Bun.TransactionSQL) => Promise<unknown>) =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    await work(tx);
  });

beforeAll(async () => {
  db = await database();
  gh = standIn();
  deps = { endpoints: { api: gh.url, web: gh.url }, sealing: { seal, open }, sleep: async () => {}, ports, app: gh.app };
  const areas = [githubArea(deps)];
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  owner = await person(a, "a", "p_aaaaaaaa", "owner");
  // The bot's repo, and another of the account's (private), on an installation that
  // grants Administration: an agent's token mustn't hold it.
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web", "acme/shots-private"], permissions: { contents: "write", metadata: "read", administration: "write" } }];
  await bound(db.admin, a, { id: 11, account: "acme" });
  // Where the App reaches is known once read: a Test reads it.
  await owner.call("github_app_test");
  order = await project(db, a, "m1", "p1", "Ship the web");
  nobodys = await project(db, a, "m1", "p1", "Nobody started this");
  const connection = randomUUID();
  await asTeam(a, async (tx) => {
    await tx`update workstreams set data = data || ${{ startedBy: { personId: "p_aaaaaaaa", name: "Ada" } }}::jsonb where n = ${Number(order.workstreamId.slice(1))}`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m1', 'p1', 'web', 'm1', 'p1', 'github.com/acme/web')`;
    await tx`insert into machines (machine_id, data) values ('m1', ${{ machineId: "m1", boxPubKey: Buffer.from(publicKeyOf(machineSecret)).toString("base64") }}::jsonb)`;
    await tx`insert into connections (connection_id, instance_id, kind, subject) values (${connection}, ${one.id}, 'node', 'm1')`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, capabilities, seen_ms) values ('m1', ${connection}, 1, '["order_env"]'::jsonb, ${now})`;
  });
});
afterAll(() => stopWith(() => gh.stop(), db, one, two));

const at = (inst: Instance) => inst.service;
const launch = (inst: Instance, o: { projectRef: ProjectRef; workstreamId: string }, writer = true, access: RepoAccess = "write") =>
  deliverAtLaunch(deps, at(inst), a, o.projectRef, o.workstreamId, undefined, writer, o.projectRef, access);
const kept = (teamId: string) => at(one).db.transaction(teamId, keptAll);

test("at launch, work nobody started gets the App's installation token, sealed to the checkout machine", async () => {
  expect(await launch(two, nobodys)).toBeUndefined();
  expect(last()).toEqual({ machineId: "m1", sink: `order:m1:${nobodys.workstreamId}`, token: (gh.minted.get(11) ?? []).at(-1) as string });
  expect(env.get(`m1/p1/${nobodys.workstreamId}/GH_TOKEN`)).toMatchObject({ fingerprint: fingerprintOf(last()?.token as string), requestId: "github" });
  expect((await kept(a)).find((k) => k.order === nobodys.workstreamId)).toMatchObject({ blocked: false, expiresMs: now + 60 * 60_000 });
  // The team's sweep is due while it has tokens out; the token is in no row of the service's.
  expect((await db.admin`select 1 from jobs where team_id = ${a} and kind = ${TOKENS_JOB}`).length).toBe(1);
  expect(JSON.stringify(await db.admin`select * from github_order_tokens`)).not.toContain("ghs_");
});

/** The repositories `token` reaches, as GitHub lists them to an installation token. */
async function reached(token: string): Promise<string[]> {
  const got = (await (await fetch(`${gh.url}/installation/repositories?per_page=100`, { headers: { authorization: `Bearer ${token}` } })).json()) as { repositories: { full_name: string }[] };
  return got.repositories.map((r) => r.full_name);
}

test("an agent working as the App reaches only its bot's repo, never with Administration", async () => {
  const token = of(nobodys) as string;
  expect(await reached(token)).toEqual(["acme/web"]);
  expect(gh.scoped.get(token)).toEqual(["web"]);
  expect(Object.keys(gh.tokenPermissions.get(token) ?? {})).not.toContain("administration");
  expect(Object.keys(gh.tokenPermissions.get(token) ?? {})).toContain("contents");
});

test("once its starter connects, their own token, which the sweep renews from either instance, once", async () => {
  await owner.call("github_connect", { code: gh.signInCode("ada-gh", VERIFIER), codeVerifier: VERIFIER, redirectUri: CALLBACK });
  expect(await at(one).db.transaction(a, (tx) => refusal(tx, order.projectRef, order.workstreamId, "write"))).toBeUndefined();
  const n = handed.length;
  expect(await launch(one, order)).toBeUndefined();
  expect(handed.length - n).toBe(1);
  const handedFirst = last()?.token as string;
  expect(handedFirst).toStartWith("ghu_");
  expect([...gh.granted]).toContain(handedFirst);
  // What the agents hold is GitHub's narrowed token; the person's own stays with the service.
  const first = gh.scopedUser.get(handedFirst)?.parent as string;
  expect(first).toStartWith("ghu_");
  expect([...gh.granted]).toContain(first);
  // Within two hours of its end: one instance renews it, and while GitHub answers that, the other asks too and waits
  // for it: the refresh ends the token it has. GitHub rotates the refresh token once.
  now += 7 * 60 * 60_000;
  const before = gh.refreshed;
  const atGithub = gate();
  const answer = gate();
  gh.holdRefresh = () => {
    atGithub.open();
    return answer.wait;
  };
  const renewing = userToken(deps, at(one), a, "p_aaaaaaaa");
  await atGithub.wait;
  const waiting = userToken({ ...deps, sleep: async () => answer.open() }, at(two), a, "p_aaaaaaaa");
  const renewed = (await renewing)?.token as string;
  expect(renewed).not.toBe(first);
  expect((await waiting)?.token).toBe(renewed);
  expect(gh.refreshed - before).toBe(1);
  // The refresh handed the renewed one, narrowed, to the order's agents before it returned, not a sweep later; GitHub
  // ended the one before, and the one narrowed from it.
  expect(gh.scopedUser.get(of(order) ?? "")?.parent).toBe(renewed);
  expect(of(order)).not.toBe(handedFirst);
  expect(gh.granted.has(first)).toBe(false);
  expect(gh.granted.has(handedFirst)).toBe(false);
  await renew(deps, at(two), a);
  expect(gh.scopedUser.get(of(order) ?? "")?.parent).toBe(renewed);
  // The App's token for the other order was renewed in the same pass.
  expect(of(nobodys)).toStartWith("ghs_");
  expect(await reached(of(nobodys)!)).toEqual(["acme/web"]);
  expect((await kept(a)).find((k) => k.order === order.workstreamId)?.blocked).toBe(false);
});

test("connected again by its starter, taken off the bot since: a limited bot's agents hold the new token at once", async () => {
  await limitBot(db, a, order.projectRef, [], false);
  const before = of(order);
  await owner.call("github_connect", { code: gh.signInCode("ada-gh", VERIFIER), codeVerifier: VERIFIER, redirectUri: CALLBACK });
  await limitBot(db, a, order.projectRef, undefined, false);
  const held = of(order);
  expect(held).not.toBe(before);
  expect(gh.scopedUser.get(held ?? "")?.parent).toBe((await userToken(deps, at(one), a, "p_aaaaaaaa"))?.token as string);
});

test("a person's token reaches a computer only as GitHub narrowed it: the bot's repos, never Administration", async () => {
  const people = handed.filter((h) => h.token.startsWith("ghu_"));
  expect(people.length).toBeGreaterThan(1);
  for (const h of people) {
    const made = gh.scopedUser.get(h.token);
    expect(made).toMatchObject({ target: "acme" });
    expect(made?.repositories).toEqual(["web"]);
    expect(made?.permissions.administration).toBeUndefined();
    // The whole token it was made from stays with the service.
    expect(handed.some((x) => x.token === made?.parent)).toBe(false);
  }
  // GitHub making one wider than asked: revoked at once, never handed; the launch's agents get one GitHub narrowed
  // before from Ada's token as it is now, for acme.
  const n = handed.length;
  gh.scopeWider = true;
  const wide = await project(db, a, "m1", "p1", "Wide");
  await asTeam(a, (tx) => tx`update workstreams set data = data || ${{ startedBy: { personId: "p_aaaaaaaa", name: "Ada" } }}::jsonb where n = ${Number(wide.workstreamId.slice(1))}`);
  expect(await launch(one, wide)).toBeUndefined();
  const revoked = [...gh.scopedUser.keys()].at(-1) as string;
  expect(gh.granted.has(revoked)).toBe(false);
  expect(handed.slice(n).map((h) => h.token)).toEqual([of(order) as string]);
  expect(gh.scopedUser.get(of(wide) ?? "")?.permissions.administration).toBeUndefined();
  // The sweep then hands it a narrowed one.
  await renew(deps, at(two), a);
  expect(gh.scopedUser.get(of(wide) ?? "")).toMatchObject({ target: "acme" });
  expect(gh.scopedUser.get(of(wide) ?? "")?.permissions.administration).toBeUndefined();
  await asTeam(a, (tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where n = ${Number(wide.workstreamId.slice(1))}`);
  await renew(deps, at(two), a);
});

test("two launches of one order on one computer at once, GitHub refusing the second: its agents keep the first's working token, never the placeholder under a record that says it works", async () => {
  const raced = await project(db, a, "m1", "p1", "Raced");
  await asTeam(a, (tx) => tx`update workstreams set data = data || ${{ startedBy: { personId: "p_aaaaaaaa", name: "Ada" } }}::jsonb where n = ${Number(raced.workstreamId.slice(1))}`);
  // The first's token reaches the node, whose answer is slow; meanwhile GitHub drops the second's narrowing.
  const kept1 = gate();
  const answer = gate();
  holdAnswer = () => {
    kept1.open();
    return answer.wait;
  };
  const first = launch(one, raced);
  await kept1.wait;
  const working = last()?.token as string;
  expect(working).toStartWith("ghu_");
  gh.failNext = [{ status: 502 }];
  // The second waits for the first's hand-over to end (its first wait lets the first's answer come).
  // It looked for one there before the first's was recorded, so it asks GitHub too.
  let looked = false;
  const list: Ports["orderEnv"]["list"] = async (...args) => (looked ? ports.orderEnv.list(...args) : ((looked = true), []));
  const second = deliverAtLaunch({ ...deps, ports: { ...ports, orderEnv: { ...ports.orderEnv, list } }, sleep: async () => answer.open() }, at(two), a, raced.projectRef, raced.workstreamId, undefined, true, raced.projectRef, "write");
  const pending = await second;
  answer.open();
  expect(await first).toBeUndefined();
  expect(gh.failNext).toEqual([]);
  // The sweep after leaves the agents holding a token GitHub takes, whichever way the two went.
  await renew(deps, at(two), a);
  expect(of(raced)).not.toBe(UNRENEWED_TOKEN);
  expect(gh.scopedUser.get(of(raced) ?? "")?.parent).toStartWith("ghu_");
  // Never told to wait for a token its agents already hold.
  if (of(raced) === working) expect(pending).toBeUndefined();
  await asTeam(a, (tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where n = ${Number(raced.workstreamId.slice(1))}`);
  await renew(deps, at(two), a);
});

test("GitHub answering 500 to a narrowing: asked again at once, and the launch's agents get a working token, not the placeholder", async () => {
  const flaky = await project(db, a, "m1", "p1", "Flaky narrowing");
  await asTeam(a, (tx) => tx`update workstreams set data = data || ${{ startedBy: { personId: "p_aaaaaaaa", name: "Ada" } }}::jsonb where n = ${Number(flaky.workstreamId.slice(1))}`);
  const made = gh.scopedUser.size;
  gh.failNext = [{ status: 500 }, { status: 500 }];
  expect(await launch(one, flaky)).toBeUndefined();
  expect(gh.failNext).toEqual([]);
  // A new one, GitHub's third answer.
  expect(gh.scopedUser.size).toBe(made + 1);
  expect(gh.scopedUser.get(of(flaky) ?? "")).toMatchObject({ target: "acme" });
  await asTeam(a, (tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where n = ${Number(flaky.workstreamId.slice(1))}`);
  await renew(deps, at(one), a);
});

test("GitHub answering 500 to every narrowing: a launch's agents get a live one narrowed before from the person's token for those repos", async () => {
  const down = await project(db, a, "m1", "p1", "GitHub down");
  await asTeam(a, (tx) => tx`update workstreams set data = data || ${{ startedBy: { personId: "p_aaaaaaaa", name: "Ada" } }}::jsonb where n = ${Number(down.workstreamId.slice(1))}`);
  const n = handed.length;
  const made = gh.scopedUser.size;
  gh.failNext = [{ status: 500 }, { status: 500 }, { status: 500 }];
  expect(await launch(one, down)).toBeUndefined();
  expect(gh.failNext).toEqual([]);
  expect(gh.scopedUser.size).toBe(made);
  // Several live tokens from the same parent can have the same expiry.
  const reused = handed.slice(n).map((h) => h.token);
  expect(reused).toHaveLength(1);
  expect(gh.scopedUser.get(reused[0]!)?.parent === gh.scopedUser.get(of(order)!)?.parent).toBe(true);
  expect(gh.scopedUser.get(reused[0]!)?.repositories).toEqual(["web"]);
  expect(reused).not.toContain(UNRENEWED_TOKEN);
  expect(gh.granted.has(reused[0] as string)).toBe(true);
  expect((await kept(a)).find((k) => k.order === down.workstreamId)).toMatchObject({ blocked: false });
  await asTeam(a, (tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where n = ${Number(down.workstreamId.slice(1))}`);
  await renew(deps, at(one), a);
});

test("reviewers reach the bot's sibling repo, never another owner's namesake or a repo removed during a GitHub outage", async () => {
  const review = await project(db, a, "m1", "reviews", "Review the shots");
  const app = await project(db, a, "m1", "reviews", "Review as the App");
  await asTeam(a, async (tx) => {
    await tx`update workstreams set data = data || ${{ startedBy: { personId: "p_aaaaaaaa", name: "Ada" } }}::jsonb where n = ${Number(review.workstreamId.slice(1))}`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values
      ('m1', 'reviews', 'shots', 'm1', 'reviews', 'github.com/acme/shots-private'),
      ('m1', 'reviews', 'web', 'm1', 'site', 'github.com/acme/web'),
      ('m1', 'reviews', 'other', 'm1', 'other', 'github.com/elsewhere/private')`;
  });
  expect(await launch(one, review, false)).toBeUndefined();
  expect(gh.scopedUser.get(of(review)!)?.repositories).toEqual(["shots-private", "web"]);
  expect(await launch(one, app, false)).toBeUndefined();
  expect(gh.scoped.get(of(app)!)).toEqual(["shots-private", "web"]);
  await asTeam(a, (tx) => tx`delete from repos where project_id = 'reviews' and name = 'web'`);
  gh.failNext = [{ status: 500 }, { status: 500 }, { status: 500 }];
  expect(await launch(two, review, false)).toBe(TOKEN_PENDING);
  expect(of(review) === UNRENEWED_TOKEN).toBe(true);
  await renew(deps, at(one), a);
  expect(gh.scopedUser.get(of(review)!)?.repositories).toEqual(["shots-private"]);
  expect(await reached(of(app)!)).toEqual(["acme/shots-private"]);
  await asTeam(a, (tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where project_id = 'reviews'`);
  await renew(deps, at(one), a);
});

test("a second launch of an order on a computer goes on with the token it has there: GitHub makes none; a change of repos, person, order, computer, project, end or cut makes a new one", async () => {
  const again = await project(db, a, "m1", "p1", "Launched again");
  const startedBy = (id: string | undefined) =>
    asTeam(a, (tx) => tx`update workstreams set data = (data - 'startedBy') || ${id === undefined ? {} : { startedBy: { personId: id, name: "Ada" } }}::jsonb where n = ${Number(again.workstreamId.slice(1))}`);
  /** What a launch did: tokens GitHub narrowed, tokens the App minted, and what the node was sent. */
  const does = async (o = again, inst = one) => {
    const [narrowed, minted, n] = [gh.scopedUser.size, (gh.minted.get(11) ?? []).length, handed.length];
    expect(await launch(inst, o)).toBeUndefined();
    return { narrowed: gh.scopedUser.size - narrowed, minted: (gh.minted.get(11) ?? []).length - minted, sent: handed.slice(n).map((h) => h.token) };
  };
  const id = (o = again) => Number(o.workstreamId.slice(1));
  const ends = gh.tokenEndsMs;
  gh.tokenEndsMs = () => now + 60 * 60_000;
  await startedBy("p_aaaaaaaa");
  expect((await does()).narrowed).toBe(1);
  const first = of(again) as string;
  // Again, from either instance: the same token, sent again to a machine that keeps its own variables, and not at all
  // to RUNNER_ID, whose variables are fleetd's rows.
  expect(await does(again, two)).toEqual({ narrowed: 0, minted: 0, sent: [first] });
  keptHere = true;
  expect(await does()).toEqual({ narrowed: 0, minted: 0, sent: [] });
  // Another order of hers on the same computer gets its own.
  const next = await project(db, a, "m1", "p1", "Another of hers");
  await asTeam(a, (tx) => tx`update workstreams set data = data || ${{ startedBy: { personId: "p_aaaaaaaa", name: "Ada" } }}::jsonb where n = ${id(next)}`);
  expect((await does(next)).narrowed).toBe(1);
  expect(of(next)).not.toBe(first);
  // The bot's repos changed: one for those, then for the ones after.
  await asTeam(a, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m1', 'p1', 'shots', 'm1', 'shots', 'github.com/acme/shots-private')`);
  expect((await does()).narrowed).toBe(1);
  expect(gh.scopedUser.get(of(again)!)?.repositories).toEqual(["web", "shots-private"]);
  await asTeam(a, (tx) => tx`delete from repos where project_id = 'p1' and name = 'shots'`);
  expect((await does()).narrowed).toBe(1);
  expect(gh.scopedUser.get(of(again)!)?.repositories).toEqual(["web"]);
  // Nobody's now: the App's own, never hers; that one goes on too, and then hers again, never the App's.
  await startedBy(undefined);
  expect((await does()).sent[0]).toStartWith("ghs_");
  expect(await does(again, two)).toEqual({ narrowed: 0, minted: 0, sent: [] });
  await startedBy("p_aaaaaaaa");
  expect((await does()).narrowed).toBe(1);
  // A record or a computer that isn't this one's.
  for (const change of [
    (tx: Bun.TransactionSQL) => tx`update github_order_tokens set blocked = 1 where workstream_id = ${again.workstreamId}`,
    (tx: Bun.TransactionSQL) => tx`update github_order_tokens set person_id = 'p_bbbbbbbb' where workstream_id = ${again.workstreamId}`,
    (tx: Bun.TransactionSQL) => tx`update github_order_tokens set project_id = 'p2' where workstream_id = ${again.workstreamId}`,
    (tx: Bun.TransactionSQL) => tx`update github_order_tokens set checkout_machine_id = 'm2' where workstream_id = ${again.workstreamId}`,
    // Within the two hours its sweep would renew it in.
    (tx: Bun.TransactionSQL) => tx`update github_order_tokens set expires_ms = ${now + 119 * 60_000} where workstream_id = ${again.workstreamId}`,
    // Cut off, narrowed from a token of hers a refresh ended, or no longer recorded as handed.
    (tx: Bun.TransactionSQL) => tx`update github_handed_tokens set cut_ms = ${now} where left(token_key, 8) = ${fingerprintOf(of(again)!)}`,
    (tx: Bun.TransactionSQL) => tx`update github_handed_tokens set source_key = 'ended' where left(token_key, 8) = ${fingerprintOf(of(again)!)}`,
    (tx: Bun.TransactionSQL) => tx`delete from github_handed_tokens where left(token_key, 8) = ${fingerprintOf(of(again)!)}`,
  ]) {
    expect((await does()).narrowed).toBe(0);
    await asTeam(a, change);
    const did = await does();
    expect(did.narrowed).toBe(1);
    expect(did.sent).toEqual([[...gh.scopedUser.keys()].at(-1) as string]);
    await asTeam(a, async (tx) => {
      await tx`delete from github_order_tokens where checkout_machine_id = 'm2'`;
      await tx`update github_order_tokens set project_id = 'p1' where workstream_id = ${again.workstreamId}`;
    });
  }
  // The node last answered for a placeholder, or for nothing.
  const row = `m1/p1/${again.workstreamId}/GH_TOKEN`;
  env.set(row, { ...(env.get(row) as OrderEnvRow), fingerprint: fingerprintOf(UNRENEWED_TOKEN), bytes: UNRENEWED_TOKEN.length });
  expect((await does()).narrowed).toBe(1);
  env.delete(row);
  expect((await does()).narrowed).toBe(1);
  keptHere = false;
  gh.tokenEndsMs = ends;
  await asTeam(a, (tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where n in (${id()}, ${id(next)})`);
  await renew(deps, at(two), a);
});

test("agents a placeholder reached under a record that says a working token: the next sweep hands them one, without waiting for the record's end", async () => {
  const left = await project(db, a, "m1", "p1", "Left refused");
  await asTeam(a, (tx) => tx`update workstreams set data = data || ${{ startedBy: { personId: "p_aaaaaaaa", name: "Ada" } }}::jsonb where n = ${Number(left.workstreamId.slice(1))}`);
  expect(await launch(one, left)).toBeUndefined();
  // Whatever left it so, the node's last answer for the order is the placeholder's while the record is fresh.
  env.set(`m1/p1/${left.workstreamId}/GH_TOKEN`, { name: "GH_TOKEN", fingerprint: fingerprintOf(UNRENEWED_TOKEN), bytes: UNRENEWED_TOKEN.length, requestId: "github", updatedAt: new Date(now).toISOString() });
  handed.push({ machineId: "m1", sink: `order:m1:${left.workstreamId}`, token: UNRENEWED_TOKEN });
  expect((await kept(a)).find((k) => k.order === left.workstreamId)).toMatchObject({ blocked: false });
  await renew(deps, at(one), a);
  expect(gh.scopedUser.get(of(left) ?? "")?.parent).toStartWith("ghu_");
  expect(env.get(`m1/p1/${left.workstreamId}/GH_TOKEN`)?.fingerprint).toBe(fingerprintOf(of(left) as string));
  await asTeam(a, (tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where n = ${Number(left.workstreamId.slice(1))}`);
  await renew(deps, at(one), a);
});

test("removing a person from the team takes their orders' tokens back at once, from the removal's own transaction, and revokes them at GitHub", async () => {
  // Bo, connected, starts an order of their own; then an owner removes them.
  const bo = await person(a, "a", "p_bbbbbbbb", "member");
  await bo.call("github_connect", { code: gh.signInCode("bo-gh", VERIFIER), codeVerifier: VERIFIER, redirectUri: CALLBACK });
  theirs = await project(db, a, "m1", "p1", "Bo's order");
  await asTeam(a, (tx) => tx`update workstreams set data = data || ${{ startedBy: { personId: "p_bbbbbbbb", name: "Bo" } }}::jsonb where n = ${Number(theirs.workstreamId.slice(1))}`);
  expect(await launch(one, theirs)).toBeUndefined();
  expect(of(theirs)).toStartWith("ghu_");
  const narrowedBo = of(theirs) as string;
  const ada = of(order) as string;
  expect(gh.granted.has(ada)).toBe(true);
  await at(one).db.transaction(a, (tx) => removePerson(tx, "p_bbbbbbbb", undefined, now));
  // The jobs loop takes it within a second, on any instance: the sweep and the revoke.
  await two.jobs();
  await drainPasses(at(two));
  expect(of(theirs)).toBe(BLOCKED_TOKEN);
  expect((await kept(a)).find((k) => k.order === theirs.workstreamId)?.blocked).toBe(true);
  const told = (await db.admin<{ trigger: { text: string } }[]>`select trigger from lead_triggers where team_id = ${a}`).map((t) => t.trigger.text);
  expect(told).toContain(`${theirs.workstreamId}: this order's GitHub access ended because the person who started it left the team; someone on the team can start it again.`);
  // The token narrowed from Bo's for their order's agents is revoked at GitHub by itself: a copy works nowhere.
  // Ada's, and her account's grant, are untouched.
  expect(gh.granted.has(narrowedBo)).toBe(false);
  expect(gh.granted.has(ada)).toBe(true);
  expect(gh.grantsDeleted).toBe(0);
});

test("disconnecting takes Ada's token back: her order's running agents go on as fleetd's App at once, never on her login, and the lead is told", async () => {
  const before = of(order);
  expect(gh.granted.has(before as string)).toBe(true);
  await owner.call("github_disconnect");
  // The token narrowed from hers for the order's agents is revoked at GitHub by itself, at once: a copy left on a
  // machine works nowhere. Never her account's grant, which other workspaces linking it rely on.
  expect(gh.granted.has(before as string)).toBe(false);
  expect(gh.grantsDeleted).toBe(0);
  // One narrowed from hers by a pass still at work is never recorded, so never handed (the pass revokes it).
  expect(await record(deps.sealing, at(one), a, { kind: "scoped", person: "p_aaaaaaaa", scope: '["acme/web"]', token: "ghu_late", expiresMs: now + 3_600_000 })).toBe(false);
  // Her running agents' token is the installation's now, not hers and not a refused placeholder.
  expect(last()?.sink).toBe(`order:m1:${order.workstreamId}`);
  expect(await reached(of(order)!)).toEqual(["acme/web"]);
  expect(of(order)).not.toBe(before);
  expect(handed.some((h) => h.token === BLOCKED_TOKEN && h.sink === `order:m1:${order.workstreamId}`)).toBe(false);
  expect((await kept(a)).find((k) => k.order === order.workstreamId)).toMatchObject({ blocked: false });
  expect((await kept(a)).find((k) => k.order === order.workstreamId)?.person).toBeUndefined();
  const triggers = await db.admin<{ trigger: { text: string } }[]>`select trigger from lead_triggers where team_id = ${a}`;
  expect(triggers.some((t) => t.trigger.text === `${order.workstreamId}: Ada's GitHub is no longer connected, so its agents push and open PRs as fleetd's App from their next command. For them to work as Ada again, Ada connects GitHub again in Settings › Account › GitHub.`)).toBe(true);
  // A writer launched now works as the App too.
  expect(await launch(two, order)).toBeUndefined();
  expect(last()?.sink).toBe(`order:m1:${order.workstreamId}`);
  expect(await reached(of(order)!)).toEqual(["acme/web"]);
});

test("GitHub giving no token at launch: the task starts, told so, and its agents hold UNRENEWED_TOKEN until the sweep", async () => {
  other = await project(db, a, "m1", "p1", "Third");
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web"], refused: true }];
  now += 20 * 60_000;
  expect(await launch(one, other)).toBe(TOKEN_PENDING);
  expect(last()).toMatchObject({ sink: `order:m1:${other.workstreamId}`, token: UNRENEWED_TOKEN });
  // GitHub takes the installation again; once the App is read again, the sweep hands the order a working token.
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web"] }];
  await owner.call("github_app_test");
  await renew(deps, at(two), a);
  expect(of(other)).toStartWith("ghs_");
});

test("an agent whose push found its order's token a placeholder asks, and the machine holds a working one before the answer, not at the next sweep", async () => {
  const asks = await project(db, a, "m1", "p1", "Asks now");
  const ends = gh.tokenEndsMs;
  gh.tokenEndsMs = () => now + 60 * 60_000;
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web"], refused: true }];
  now += 20 * 60_000;
  expect(await launch(one, asks)).toBe(TOKEN_PENDING);
  expect(of(asks)).toBe(UNRENEWED_TOKEN);
  // GitHub back, a minute on: the ask hands a working token at once, from either instance.
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web"] }];
  await owner.call("github_app_test");
  now += 60_000;
  // Asked as its bot, which sees no limited one: it reads its own order's tokens alone.
  expect(await viewing(byBot(asks.projectRef), () => renewNow(deps, at(two), a, asks.workstreamId, "m1"))).toEqual({ renewed: "yes" });
  const got = of(asks);
  expect(got).toStartWith("ghs_");
  expect(gh.scoped.get(got!)).toEqual(["web"]);
  expect((await kept(a)).find((k) => k.order === asks.workstreamId)?.blocked).toBe(false);
  // The order's other agents asking next read it: GitHub isn't asked, nothing is handed again.
  const count = handed.length;
  expect(await renewNow(deps, at(one), a, asks.workstreamId, "m1")).toEqual({ renewed: "yes" });
  expect(handed.length).toBe(count);
  // GitHub no longer reaching the repository: the token is taken back, and the agent told so, never a yes.
  now += 2 * 60 * 60_000;
  gh.installs = [{ id: 11, account: "acme", all: false, repos: ["acme/other"] }];
  await owner.call("github_app_test");
  expect(await renewNow(deps, at(one), a, asks.workstreamId, "m1")).toEqual({ renewed: "no", problem: "GitHub no longer gives the workspace a token for this order's repository" });
  expect(dropped.splice(dropped.indexOf(`m1/p1/${asks.workstreamId}/GH_TOKEN`), 1)).toEqual([`m1/p1/${asks.workstreamId}/GH_TOKEN`]);
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web"] }];
  await owner.call("github_app_test");
  // Another machine holds none of the order's; only a task's session asks, as the lead call.
  expect(await renewNow(deps, at(one), a, asks.workstreamId, "m9")).toEqual({ renewed: "no", problem: "the workspace hands this order no GitHub token on this machine" });
  expect(OPS.github_token_renew).toBe(GITHUB_CALLS.github_token_renew);
  const lead = { projectRef: asks.projectRef, by: "lead:m1/p1", agent: { kind: "lead" } } as const;
  await expect(renewCall(at(one), a, lead as never, { op: "github_token_renew" }, deps)).rejects.toMatchObject({ code: "forbidden" });
  await expect(renewCall(at(one), a, { ...lead, agent: { kind: "task", taskId: "T404" } } as never, { op: "github_token_renew" }, deps)).rejects.toMatchObject({ code: "not_found" });
  // Bo's order, cut off when an owner removed Bo: an ask never carries it on as the App, and nothing is handed.
  const before = handed.length;
  expect(await renewNow(deps, at(one), a, theirs.workstreamId, "m1")).toEqual({ renewed: "no", problem: "the person who started this order is no longer on the team, so its agents get no GitHub token" });
  expect(of(theirs)).toBe(BLOCKED_TOKEN);
  expect(handed.length).toBe(before);
  // A closed order's agents get none either, even before the sweep forgets its record.
  expect(await launch(one, asks)).toBeUndefined();
  const relaunched = handed.length;
  await asTeam(a, (tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where n = ${Number(asks.workstreamId.slice(1))}`);
  now += 2 * 60 * 60_000;
  expect(await renewNow(deps, at(one), a, asks.workstreamId, "m1")).toEqual({ renewed: "no", problem: "the order is closed" });
  expect(handed.length).toBe(relaunched);
  await renew(deps, at(one), a);
  gh.tokenEndsMs = ends;
});

test("an order on fleetd's App token whose starter is removed from the team: the sweep cuts its agents off as an ask does, never renews it as the App", async () => {
  const ends = gh.tokenEndsMs;
  gh.tokenEndsMs = () => now + 60 * 60_000;
  // Cy never connects GitHub: their order's agents work as the App.
  await person(a, "a", "p_cccccccc", "member");
  const cys = await project(db, a, "m1", "p1", "Cy's order");
  await asTeam(a, (tx) => tx`update workstreams set data = data || ${{ startedBy: { personId: "p_cccccccc", name: "Cy" } }}::jsonb where n = ${Number(cys.workstreamId.slice(1))}`);
  expect(await launch(one, cys)).toBeUndefined();
  expect(of(cys)).toStartWith("ghs_");
  expect((await kept(a)).find((k) => k.order === cys.workstreamId)?.person).toBeUndefined();
  // Removed, the removal's own job not run yet (a machine that didn't take it): the sweep does it.
  await at(one).db.transaction(a, (tx) => removePerson(tx, "p_cccccccc", undefined, now));
  // Past the App token's end: the sweep takes it back rather than hand them a new one.
  now += 2 * 60 * 60_000;
  await renew(deps, at(two), a);
  expect(of(cys)).toBe(BLOCKED_TOKEN);
  expect((await kept(a)).find((k) => k.order === cys.workstreamId)?.blocked).toBe(true);
  // The lead hears why in words that fit: no reconnecting brings it back.
  const lines = (await db.admin<{ trigger: { text: string } }[]>`select trigger from lead_triggers where team_id = ${a}`).map((t) => t.trigger.text);
  expect(lines).toContain(`${cys.workstreamId}: this order's GitHub access ended because the person who started it left the team; someone on the team can start it again.`);
  expect(lines.some((l) => l.startsWith(`${cys.workstreamId}:`) && l.includes("connect GitHub"))).toBe(false);
  // And it stays so: neither the next pass nor an ask hands them one.
  const count = handed.length;
  await renew(deps, at(one), a);
  expect(await renewNow(deps, at(one), a, cys.workstreamId, "m1")).toMatchObject({ renewed: "no" });
  expect(handed.length).toBe(count);
  await asTeam(a, (tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where n = ${Number(cys.workstreamId.slice(1))}`);
  await renew(deps, at(one), a);
  gh.tokenEndsMs = ends;
});

test("removing the starter of an order on fleetd's App token cuts its agents off at once, and a task started in it later gets no token, told why", async () => {
  await person(a, "a", "p_dddddddd", "member");
  const dees = await project(db, a, "m1", "p1", "Dee's order");
  await asTeam(a, (tx) => tx`update workstreams set data = data || ${{ startedBy: { personId: "p_dddddddd", name: "Dee" } }}::jsonb where n = ${Number(dees.workstreamId.slice(1))}`);
  expect(await launch(one, dees)).toBeUndefined();
  expect(of(dees)).toStartWith("ghs_");
  await at(one).db.transaction(a, (tx) => removePerson(tx, "p_dddddddd", undefined, now));
  // The removal's own job, within a second, not the next sweep's.
  const due = await db.admin<{ n: number }[]>`select count(*)::int as n from jobs where team_id = ${a} and kind = 'github.withdraw' and data ->> 'personId' = 'p_dddddddd'`;
  expect(due[0]?.n).toBe(1);
  await two.jobs();
  await drainPasses(at(two));
  expect(of(dees)).toBe(BLOCKED_TOKEN);
  expect((await kept(a)).find((k) => k.order === dees.workstreamId)?.blocked).toBe(true);
  const left = `${dees.workstreamId}: this order's GitHub access ended because the person who started it left the team; someone on the team can start it again.`;
  // A task started in it now: nothing handed, and the task told why.
  const count = handed.length;
  expect(await launch(two, dees)).toBe(left);
  expect(handed.length).toBe(count);
  // Nor an order of theirs that held no token yet: its agents get the placeholder, never a token or the machine's login.
  const later = await project(db, a, "m1", "p1", "Dee's other order");
  await asTeam(a, (tx) => tx`update workstreams set data = data || ${{ startedBy: { personId: "p_dddddddd", name: "Dee" } }}::jsonb where n = ${Number(later.workstreamId.slice(1))}`);
  expect(await launch(one, later)).toBe(`${later.workstreamId}: this order's GitHub access ended because the person who started it left the team; someone on the team can start it again.`);
  expect(handed.filter((h) => h.sink === `order:m1:${later.workstreamId}`).map((h) => h.token)).toEqual([BLOCKED_TOKEN]);
  await asTeam(a, (tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where n = ${Number(later.workstreamId.slice(1))}`);
  // On a repo fleetd's App doesn't reach, fleetd hands nothing, not even the placeholder: the machine's own login stays.
  const outside = await project(db, a, "m1", "p9", "Dee's order elsewhere");
  await asTeam(a, async (tx) => {
    await tx`update workstreams set data = data || ${{ startedBy: { personId: "p_dddddddd", name: "Dee" } }}::jsonb where n = ${Number(outside.workstreamId.slice(1))}`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m1', 'p9', 'lib', 'm1', 'p9', 'github.com/zeta/lib')`;
  });
  expect(await launch(one, outside)).toBeUndefined();
  expect(handed.filter((h) => h.sink === `order:m1:${outside.workstreamId}`)).toEqual([]);
  expect((await kept(a)).some((k) => k.order === outside.workstreamId)).toBe(false);
  await asTeam(a, (tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where n = ${Number(outside.workstreamId.slice(1))}`);
  // A machine that can't take the placeholder: the launch throws, so no writer starts on the machine's own login.
  const old = await project(db, a, "m3", "p3", "Dee's order on an old node");
  await asTeam(a, async (tx) => {
    await tx`update workstreams set data = data || ${{ startedBy: { personId: "p_dddddddd", name: "Dee" } }}::jsonb where n = ${Number(old.workstreamId.slice(1))}`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m3', 'p3', 'web', 'm3', 'p3', 'github.com/acme/web')`;
    await tx`insert into machines (machine_id, data) values ('m3', ${{ machineId: "m3", boxPubKey: Buffer.from(publicKeyOf(machineSecret)).toString("base64") }}::jsonb)`;
    const link = randomUUID();
    await tx`insert into connections (connection_id, instance_id, kind, subject) values (${link}, ${one.id}, 'node', 'm3')`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, capabilities, seen_ms) values ('m3', ${link}, 1, '[]'::jsonb, ${now})`;
  });
  await expect(launch(one, old)).rejects.toThrow(/too old/);
  expect((await kept(a)).some((k) => k.order === old.workstreamId)).toBe(false);
  await asTeam(a, (tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where n = ${Number(old.workstreamId.slice(1))}`);
  await asTeam(a, (tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where n = ${Number(dees.workstreamId.slice(1))}`);
  await renew(deps, at(one), a);
});

test("a closed order's record goes; removing the App takes every token back from the machines", async () => {
  await asTeam(a, (tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where n = ${Number(order.workstreamId.slice(1))}`);
  await renew(deps, at(one), a);
  expect((await kept(a)).some((k) => k.order === order.workstreamId)).toBe(false);
  // Every order that still held one, and only those, the App's and a person's alike: the machine drops each once.
  const holding = (await kept(a)).map((k) => k.order).sort();
  expect(holding).toEqual([nobodys.workstreamId, theirs.workstreamId, other.workstreamId].sort());
  await owner.call("github_app_remove");
  expect([...dropped].sort()).toEqual(holding.map((o) => `m1/p1/${o}/GH_TOKEN`));
  expect(await kept(a)).toEqual([]);
});

test("another team's rows are its own: team b holds no token and its sweep touches none of a's", async () => {
  expect(await kept(b)).toEqual([]);
  await renew(deps, at(one), b);
  expect(await at(one).db.transaction(b, (tx) => refusal(tx, order.projectRef, order.workstreamId, "write"))).toBeUndefined();
});
