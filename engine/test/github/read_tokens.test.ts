// An agent's GitHub token allows what its kind of work needs: a writer's pushes, opens pull requests and changes
// workflow files; one handed to an agent that only reads or reviews only reads, and is kept apart from the writer's
// under a name of fleetd's own. No token that goes to a computer sets a commit status: only the service's own does,
// which is how the merge train gives its verdict. Against the stand-in GitHub, whose installation holds every
// permission fleetd's App asks for and Administration; stand-in nodes on two machines, one too old to keep two tokens.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import type { ProjectRef } from "fleetd/contracts";
import { GITHUB_APP_PERMISSIONS } from "fleetd/hub/github_app/app_rules";
import { TRAIN_CONTEXT } from "fleetd/hub/train/text";
import { CAP_ORDER_ENV, CAP_REPO_ACCESS } from "fleetd/shared/node_link";
import { READ_NAMES, type RepoAccess } from "fleetd/shared/repo_access";
import { openSealed, publicKeyOf } from "fleetd/shared/sealed_box_core";
import { type Deps, installationToken } from "../../src/github/app.ts";
import { githubArea } from "../../src/github/area.ts";
import { forRepo, reposTokenFor, tokenFor } from "../../src/github/index.ts";
import type { OrderEnvRow, Ports } from "../../src/github/ports.ts";
import { deliverAtLaunch, keptAll, renew } from "../../src/github/sessions.ts";
import type { Instance } from "../../src/instance.ts";
import { trainGithub } from "../../src/train/github.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { database, instance, mcpClient, project, type TestDb, team, stopWith } from "../harness.ts";
import { bound, type StandIn, standIn } from "./standin.ts";

let now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };
const VERIFIER = "v".repeat(43);
const CALLBACK = "http://127.0.0.1:43124/github/callback";
const ADA = "p_aaaaaaaa";

let db: TestDb;
let gh: StandIn;
let one: Instance;
let a: string;
let deps: Deps;
let owner: Awaited<ReturnType<typeof mcpClient>>;
type Order = { projectRef: ProjectRef; workstreamId: string };
/** An order nobody started (the App's token), Ada's (her own, narrowed), and one on a machine with an older fleetd. */
let apps: Order;
let adas: Order;
let olds: Order;
/** Ada's, whose first reviewer starts after she disconnected GitHub. */
let late: Order;
const machineSecret = new Uint8Array(randomBytes(32));

/** What the stand-in nodes were handed, with the name each was to be kept under. */
const handed: { sink: string; name: string; token: string }[] = [];
const dropped: string[] = [];
const env = new Map<string, OrderEnvRow>();
const ports: Ports = {
  deliverSecret: async (_service, _team, _machineId, input) => {
    const plain = openSealed(machineSecret, new Uint8Array(Buffer.from(input.sealed, "base64")));
    if (!plain) return { error: "not sealed to this node" };
    handed.push({ sink: input.sink, name: input.envName, token: new TextDecoder().decode(plain) });
    return { fingerprint: `fp${handed.length}` };
  },
  dropOrderEnv: async (_service, _team, r, o, name) => void dropped.push(`${r.machineId}/${o}/${name}`),
  orderEnv: {
    keptHere: async () => false,
    list: async (_tx, r, o) => [...env.entries()].filter(([k]) => k.startsWith(`${r.machineId}/${o}/`)).map(([, v]) => v),
    save: async (_tx, r, o, row) => void env.set(`${r.machineId}/${o}/${row.name}`, row),
    forgetOne: async (_tx, r, o, name) => void env.delete(`${r.machineId}/${o}/${name}`),
  },
};
const READ_NAME = READ_NAMES.GH_TOKEN as string;
/** The last token the order's checkout was handed under `name`. */
const held = (o: Order, name: string) => handed.filter((h) => h.sink === `order:${o.projectRef.machineId}:${o.workstreamId}` && h.name === name).at(-1)?.token as string;
/** What GitHub says a token may do: an installation's, or one narrowed from a person's. */
const may = (token: string) => gh.tokenPermissions.get(token) ?? gh.scopedUser.get(token)?.permissions ?? {};
const launch = (o: Order, access: RepoAccess) => deliverAtLaunch(deps, one.service, a, o.projectRef, o.workstreamId, undefined, access === "write", o.projectRef, access);
const kept = async (o: Order) => (await one.service.db.transaction(a, keptAll)).filter((k) => k.order === o.workstreamId).map((k) => k.access).sort();

/** All fleetd's App asks for, and Administration, which creating a repository takes. */
const ALL = { ...Object.fromEntries(GITHUB_APP_PERMISSIONS), administration: "write" };
const WRITER = { contents: "write", pull_requests: "write", issues: "write", workflows: "write", actions: "write", statuses: "read", checks: "read", metadata: "read" };
const READER = { contents: "read", pull_requests: "read", issues: "read", actions: "read", statuses: "read", checks: "read", metadata: "read" };

const asTeam = (work: (tx: Bun.TransactionSQL) => Promise<unknown>) =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await work(tx);
  });

beforeAll(async () => {
  db = await database();
  gh = standIn();
  deps = { endpoints: { api: gh.url, web: gh.url }, sealing: { seal, open }, sleep: async () => {}, ports, app: gh.app };
  a = await team(db, "a");
  one = await instance(db, "one", { clock, areas: [githubArea(deps)] });
  const secret = `fld_${randomBytes(16).toString("hex")}`;
  const hash = new Bun.CryptoHasher("sha256").update(secret).digest("hex");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, ${ADA}, 'Ada', 'owner', ${now})`;
  await db.admin`insert into agent_keys (team_id, key_id, hash, prefix, name, grants, created_ms, kind, person_id)
    values (${a}, ${`K-${randomBytes(3).toString("hex")}`}, ${hash}, ${secret.slice(0, 8)}, ${ADA}, ${JSON.stringify([{ role: "admin", machines: "*" }])}, 0, 'human', ${ADA})`;
  owner = await mcpClient([one.httpPort], "a", secret);
  gh.appPermissions = { ...ALL };
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web"], permissions: { ...ALL } }];
  await bound(db.admin, a, { id: 11, account: "acme" });
  await owner.call("github_app_test");
  await owner.call("github_connect", { code: gh.signInCode("ada-gh", VERIFIER), codeVerifier: VERIFIER, redirectUri: CALLBACK });
  apps = await project(db, a, "m1", "p1", "Nobody started this");
  adas = await project(db, a, "m1", "p1", "Ship the web");
  olds = await project(db, a, "m2", "p2", "On an older fleetd");
  const box = Buffer.from(publicKeyOf(machineSecret)).toString("base64");
  await asTeam(async (tx) => {
    await tx`update workstreams set data = data || ${{ startedBy: { personId: ADA, name: "Ada" } }}::jsonb where n = ${Number(adas.workstreamId.slice(1))}`;
    for (const [m, p, capabilities] of [["m1", "p1", [CAP_ORDER_ENV, CAP_REPO_ACCESS]], ["m2", "p2", [CAP_ORDER_ENV]]] as const) {
      const connection = randomUUID();
      await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values (${m}, ${p}, 'web', ${m}, ${p}, 'github.com/acme/web')`;
      await tx`insert into machines (machine_id, data) values (${m}, ${{ machineId: m, boxPubKey: box }}::jsonb)`;
      await tx`insert into connections (connection_id, instance_id, kind, subject) values (${connection}, ${one.id}, 'node', ${m})`;
      await tx`insert into machine_links (machine_id, connection_id, link_id, capabilities, seen_ms) values (${m}, ${connection}, 1, ${JSON.stringify(capabilities)}::jsonb, ${now})`;
    }
  });
});
afterAll(() => stopWith(() => gh.stop(), db, one));

for (const [whose, order] of [["fleetd's App", () => apps], ["its starter", () => adas]] as const) {
  test(`an order working as ${whose}: an agent that only reads or reviews gets a token that only reads, kept apart from its writer's`, async () => {
    const o = order();
    expect(await launch(o, "read")).toBeUndefined();
    // Nothing reached the name a session reads its token by: no writer started yet.
    expect(held(o, "GH_TOKEN")).toBeUndefined();
    const read = held(o, READ_NAME);
    expect(read).toStartWith(whose === "its starter" ? "ghu_" : "ghs_");
    expect(may(read)).toEqual(READER);
    expect(await kept(o)).toEqual(["read"]);

    expect(await launch(o, "write")).toBeUndefined();
    const write = held(o, "GH_TOKEN");
    expect(write).not.toBe(read);
    expect(may(write)).toEqual(WRITER);
    // The reader's stays as it was: the writer's start hands it nothing.
    expect(held(o, READ_NAME)).toBe(read);
    expect(await kept(o)).toEqual(["read", "write"]);
    // Both are for the bot's repo alone.
    for (const token of [read, write]) expect(gh.scoped.get(token) ?? gh.scopedUser.get(token)?.repositories).toEqual(["web"]);
  });
}

test("the sweep renews each of an order's tokens under its own name, a read one still only reading", async () => {
  const before = { read: held(apps, READ_NAME), write: held(apps, "GH_TOKEN") };
  now += 50 * 60_000;
  await renew(deps, one.service, a);
  const after = { read: held(apps, READ_NAME), write: held(apps, "GH_TOKEN") };
  expect(after.read).not.toBe(before.read);
  expect(after.write).not.toBe(before.write);
  expect(may(after.read)).toEqual(READER);
  expect(may(after.write)).toEqual(WRITER);
  expect(await kept(apps)).toEqual(["read", "write"]);
});

test("no token that goes to a computer sets a commit status; the service's own, which the merge train posts with, does", async () => {
  // A lead on fleetd's computers holds a writer's; a clone, there or on a person's machine, one that only reads.
  const lead = await reposTokenFor(one.service, a, ["acme/web"], 60_000, deps);
  const clone = await tokenFor(one.service, a, "acme/web", 60_000, deps);
  if (!lead || !("token" in lead) || !clone) throw new Error("no token for the lead's computer or the clone");
  expect(may(lead.token)).toEqual(WRITER);
  expect(may(clone.token)).toEqual(READER);
  const out = [...handed.map((h) => h.token), lead.token, clone.token];
  expect(out.length).toBeGreaterThan(6);
  for (const token of out) {
    expect(may(token).statuses).toBe("read");
    expect(may(token).administration).toBeUndefined();
  }
  // The service's own, for its own calls: never one of those handed out.
  const own = await installationToken(deps, one.service, a, "acme/web");
  if (!own) throw new Error("no token of the service's own");
  expect(may(own.token).statuses).toBe("write");
  expect(may(own.token).administration).toBeUndefined();
  expect(out).not.toContain(own.token);
  // The train's status goes through, as before; GitHub refuses one posted with any token a computer holds.
  const train = trainGithub((service, team, repo) => forRepo(service, team, repo, undefined, deps));
  await train.status(one.service, a, "acme/web", "abc123", "success", "Reviewed");
  const post = (token: string) => fetch(`${gh.url}/repos/acme/web/statuses/abc123`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ state: "success", context: TRAIN_CONTEXT }) });
  expect((await post(own.token)).status).toBe(201);
  for (const token of out) expect((await post(token)).status).toBe(403);
  // Asked again, each kind gets its own back, never another's.
  expect((await installationToken(deps, one.service, a, "acme/web"))?.token).toBe(own.token);
  expect((await tokenFor(one.service, a, "acme/web", 60_000, deps))?.token).toBe(clone.token);
});

test("an installation that holds less gives no more: a token is asked with only what it was given", async () => {
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web"], permissions: { contents: "write", metadata: "read", statuses: "write" } }];
  now += 50 * 60_000;
  await renew(deps, one.service, a);
  expect(may(held(apps, "GH_TOKEN"))).toEqual({ contents: "write", metadata: "read", statuses: "read" });
  expect(may(held(apps, READ_NAME))).toEqual({ contents: "read", metadata: "read", statuses: "read" });
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web"], permissions: { ...ALL } }];
});

test("a machine whose fleetd keeps one token an order is handed no read token, and its writer's goes on as before", async () => {
  await expect(launch(olds, "read")).rejects.toThrow(/too old/);
  expect(handed.some((h) => h.sink === `order:m2:${olds.workstreamId}`)).toBe(false);
  expect(await launch(olds, "write")).toBeUndefined();
  expect(may(held(olds, "GH_TOKEN"))).toEqual(WRITER);
  expect(await kept(olds)).toEqual(["write"]);
});

test("an order's first reviewer, launched after its starter disconnected GitHub, holds a token that only reads, never none: the order goes on as fleetd's App", async () => {
  late = await project(db, a, "m1", "p1", "Started before the disconnect");
  await asTeam((tx) => tx`update workstreams set data = data || ${{ startedBy: { personId: ADA, name: "Ada" } }}::jsonb where n = ${Number(late.workstreamId.slice(1))}`);
  expect(await launch(late, "write")).toBeUndefined();
  expect(held(late, "GH_TOKEN")).toStartWith("ghu_");
  await owner.call("github_disconnect");
  // Her token is taken back from the order's writer, which goes on as the App with a writer's set.
  expect(held(late, "GH_TOKEN")).toStartWith("ghs_");
  expect(may(held(late, "GH_TOKEN"))).toEqual(WRITER);
  expect(held(late, READ_NAME)).toBeUndefined();
  expect(await launch(late, "read")).toBeUndefined();
  expect(held(late, READ_NAME)).toStartWith("ghs_");
  expect(may(held(late, READ_NAME))).toEqual(READER);
  expect(held(late, READ_NAME)).not.toBe(held(late, "GH_TOKEN"));
  const records = (await one.service.db.transaction(a, keptAll)).filter((k) => k.order === late.workstreamId);
  expect(records.map((k) => `${k.access} ${k.blocked ? "blocked" : "working"}`).sort()).toEqual(["read working", "write working"]);
});

test("a closed order's records of both kinds go; removing the App takes every token back from the machines, a read one by its own name", async () => {
  await asTeam((tx) => tx`update workstreams set state = 'done', data = data || '{"state": "done"}'::jsonb where n = ${Number(adas.workstreamId.slice(1))}`);
  await renew(deps, one.service, a);
  expect(await kept(adas)).toEqual([]);
  expect(await kept(apps)).toEqual(["read", "write"]);
  await owner.call("github_app_remove");
  expect([...dropped].sort()).toEqual(
    [`m1/${apps.workstreamId}/${READ_NAME}`, `m1/${apps.workstreamId}/GH_TOKEN`, `m1/${late.workstreamId}/${READ_NAME}`, `m1/${late.workstreamId}/GH_TOKEN`, `m2/${olds.workstreamId}/GH_TOKEN`].sort(),
  );
  expect(await one.service.db.transaction(a, keptAll)).toEqual([]);
});
