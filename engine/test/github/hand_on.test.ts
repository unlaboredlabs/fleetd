// A refresh of a person's GitHub token ends the one before at GitHub, so whoever refreshes it, on whichever instance,
// hands the new one to every checkout of each of their open orders before it returns. Two instances against the
// stand-in GitHub, which ends the old access token at a refresh as GitHub does; stand-in nodes on two machines, one of
// which can be offline or slow to take a delivery. Each checkout holds a token GitHub narrowed from the person's, which
// ends with it. Each race is forced with gates; the clock is the test's.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import type { ProjectRef } from "fleetd/contracts";
import { openSealed, publicKeyOf } from "fleetd/shared/sealed_box_core";
import type { Deps } from "../../src/github/app.ts";
import { githubArea } from "../../src/github/area.ts";
import type { OrderEnvRow, Ports } from "../../src/github/ports.ts";
import { deliverAtLaunch, renew } from "../../src/github/sessions.ts";
import type { Instance } from "../../src/instance.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { database, instance, mcpClient, project, type TestDb, team, stopWith } from "../harness.ts";
import { bound, type StandIn, standIn } from "./standin.ts";

let now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };
const VERIFIER = "v".repeat(43);
const CALLBACK = "http://127.0.0.1:43124/github/callback";
const ADA = "p_aaaaaaaa";
/** Into the last two hours of an access token GitHub gave for eight. */
const INTO_MARGIN_MS = 7 * 60 * 60_000;

let db: TestDb;
let gh: StandIn;
let one: Instance;
let two: Instance;
let a: string;
let deps: Deps;
type Order = { projectRef: ProjectRef; workstreamId: string };
/** Ada's orders: two on m1's checkout of acme/web, one on m2's of acme/api. */
let x: Order;
let y: Order;
let z: Order;
const machineSecret = new Uint8Array(randomBytes(32));

/** A promise and what settles it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** What the stand-in nodes were handed, in the order it landed; machines whose node can't take one now. */
const handed: { sink: string; token: string }[] = [];
const offline = new Set<string>();
/** Set: the next delivery to `sink` lands only once `release` settles (a slow node), and says when it is held. */
let holdNext: { sink: string; held: () => void; release: Promise<void> } | undefined;
const env = new Map<string, OrderEnvRow>();
const ports: Ports = {
  deliverSecret: async (_service, _team, machineId, input) => {
    if (offline.has(machineId)) throw new Error(`${machineId} is offline`);
    const hold = holdNext?.sink === input.sink ? holdNext : undefined;
    if (hold) {
      holdNext = undefined;
      hold.held();
      await hold.release;
    }
    const plain = openSealed(machineSecret, new Uint8Array(Buffer.from(input.sealed, "base64")));
    if (!plain) return { error: "not sealed to this node" };
    handed.push({ sink: input.sink, token: new TextDecoder().decode(plain) });
    return { fingerprint: `fp${handed.length}` };
  },
  dropOrderEnv: async () => {},
  orderEnv: {
    keptHere: async () => false,
    list: async () => [...env.values()],
    save: async (_tx, r, o, row) => void env.set(`${r.machineId}/${o}/${row.name}`, row),
    forgetOne: async (_tx, r, o, name) => void env.delete(`${r.machineId}/${o}/${name}`),
  },
};
/** The token an order's agents hold now: the last one handed to its checkout, GitHub's narrowed one (./scoped.ts). */
const raw = (o: Order) => handed.filter((h) => h.sink === `order:${o.projectRef.machineId}:${o.workstreamId}`).at(-1)?.token;
/** The person's own token it was narrowed from. */
const holds = (o: Order) => gh.scopedUser.get(raw(o) ?? "")?.parent;
/** Whether GitHub still takes it. */
const works = (token: string | undefined) => token !== undefined && gh.granted.has(token);

const asTeam = (work: (tx: Bun.TransactionSQL) => Promise<unknown>) =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await work(tx);
  });

beforeAll(async () => {
  db = await database();
  gh = standIn();
  deps = { endpoints: { api: gh.url, web: gh.url }, sealing: { seal, open }, sleep: async () => {}, ports, app: gh.app };
  const areas = [githubArea(deps)];
  a = await team(db, "a");
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  const secret = `fld_${randomBytes(16).toString("hex")}`;
  const hash = new Bun.CryptoHasher("sha256").update(secret).digest("hex");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, ${ADA}, 'Ada', 'owner', ${now})`;
  await db.admin`insert into agent_keys (team_id, key_id, hash, prefix, name, grants, created_ms, kind, person_id)
    values (${a}, ${`K-${randomBytes(3).toString("hex")}`}, ${hash}, ${secret.slice(0, 8)}, ${ADA}, ${JSON.stringify([{ role: "admin", machines: "*" }])}, 0, 'human', ${ADA})`;
  const owner = await mcpClient([one.httpPort, two.httpPort], "a", secret);
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web", "acme/api"] }];
  await bound(db.admin, a, { id: 11, account: "acme" });
  await owner.call("github_app_test");
  await owner.call("github_connect", { code: gh.signInCode("ada-gh", VERIFIER), codeVerifier: VERIFIER, redirectUri: CALLBACK });
  x = await project(db, a, "m1", "p1", "Ship the web");
  z = await project(db, a, "m1", "p1", "Fix the web");
  y = await project(db, a, "m2", "p2", "Ship the api");
  const box = Buffer.from(publicKeyOf(machineSecret)).toString("base64");
  await asTeam(async (tx) => {
    for (const o of [x, y, z]) await tx`update workstreams set data = data || ${{ startedBy: { personId: ADA, name: "Ada" } }}::jsonb where n = ${Number(o.workstreamId.slice(1))}`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m1', 'p1', 'web', 'm1', 'p1', 'github.com/acme/web')`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m2', 'p2', 'api', 'm2', 'p2', 'github.com/acme/api')`;
    for (const m of ["m1", "m2"]) {
      const connection = randomUUID();
      await tx`insert into machines (machine_id, data) values (${m}, ${{ machineId: m, boxPubKey: box }}::jsonb)`;
      await tx`insert into connections (connection_id, instance_id, kind, subject) values (${connection}, ${one.id}, 'node', ${m})`;
      await tx`insert into machine_links (machine_id, connection_id, link_id, capabilities, seen_ms) values (${m}, ${connection}, 1, '["order_env"]'::jsonb, ${now})`;
    }
  });
});
afterAll(() => stopWith(() => gh.stop(), db, one, two));

const launch = (inst: Instance, o: Order, d: Deps = deps) => deliverAtLaunch(d, inst.service, a, o.projectRef, o.workstreamId, undefined, true, o.projectRef, "write");

/** What the instances log while `work` runs. */
async function logged(work: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const info = spyOn(console, "info").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
  const warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
  try {
    await work();
  } finally {
    info.mockRestore();
    warn.mockRestore();
  }
  return lines;
}

test("a refresh at a launch whose machine is offline hands the new token to the person's other orders before it returns", async () => {
  for (const o of [x, y, z]) expect(await launch(one, o)).toBeUndefined();
  const before = holds(x);
  expect(works(before)).toBe(true);
  expect([holds(y), holds(z)]).toEqual([before, before]);
  // Into its margin, with m2 offline: a launch there refreshes it, and GitHub ends the one every order holds.
  now += INTO_MARGIN_MS;
  offline.add("m2");
  const lines = await logged(async () => {
    await expect(launch(one, y)).rejects.toThrow("m2 is offline");
  });
  expect(works(before)).toBe(false);
  expect(holds(x)).not.toBe(before);
  expect(works(raw(x))).toBe(true);
  expect(holds(z)).toBe(holds(x) as string);
  // One line for the refresh: whose, and how many checkouts got it; never a token.
  expect(lines.filter((l) => l.includes("token was refreshed"))).toEqual([`github: team ${a}: ${ADA}'s token was refreshed and handed to 2 of 3 checkouts of their open orders`]);
  expect(lines.join("\n")).not.toMatch(/gh[usr]_/);
  // m2's node links again: the first sweep after hands it over.
  offline.delete("m2");
  await renew(deps, two.service, a);
  expect(holds(y)).toBe(holds(x) as string);
  for (const order of [x, z]) expect(gh.scopedUser.get(raw(order)!)?.repositories).toEqual(["web"]);
  expect(gh.scopedUser.get(raw(y)!)?.repositories).toEqual(["api"]);
});

test("two instances at once: the one that finds the other's refresh under way gets the new token, not an error or the one it ended", async () => {
  const before = holds(x);
  // Past its end, unrenewed: a launch on each instance at once, one of which refreshes it.
  now += 9 * 60 * 60_000;
  const [refreshed, respent] = [gh.refreshed, gh.respent];
  const atGithub = gate();
  const slow = gate();
  gh.holdRefresh = () => {
    atGithub.open();
    return slow.wait;
  };
  const first = launch(one, x);
  await atGithub.wait;
  const waiting = gate();
  const waits: Deps = {
    ...deps,
    sleep: async () => {
      waiting.open();
      await Bun.sleep(5);
    },
  };
  const second = launch(two, z, waits);
  await Promise.race([waiting.wait, second]);
  slow.open();
  expect(await first).toBeUndefined();
  expect(await second).toBeUndefined();
  expect(works(before)).toBe(false);
  expect(works(raw(x))).toBe(true);
  expect([holds(y), holds(z)]).toEqual([holds(x) as string, holds(x) as string]);
  expect(gh.refreshed - refreshed).toBe(1);
  expect(gh.respent - respent).toBe(0);
});

test("a launch that read the token just before another instance's refresh hands its checkout the new one", async () => {
  const before = holds(x);
  // A launch on one reads the token, not yet due, and its node is slow to take it.
  const held = gate();
  const release = gate();
  holdNext = { sink: `order:m1:${x.workstreamId}`, held: held.open, release: release.wait };
  const slowLaunch = launch(one, x);
  await held.wait;
  // Meanwhile it comes into its margin on the other instance, whose sweep refreshes it and hands it on; at the slow
  // launch's checkout, once that hand-over ends (the node answers while the sweep waits for it).
  now += INTO_MARGIN_MS;
  await renew({ ...deps, sleep: async () => release.open() }, two.service, a);
  const renewed = holds(z);
  expect(renewed).not.toBe(before);
  expect(works(renewed)).toBe(true);
  // The slow delivery of the token the refresh ended landed first, and the new one after it, whichever handed it.
  release.open();
  expect(await slowLaunch).toBeUndefined();
  expect(holds(x)).toBe(renewed as string);
  expect(holds(y)).toBe(renewed as string);
  expect(works(raw(x))).toBe(true);
  expect(works(before)).toBe(false);
});
