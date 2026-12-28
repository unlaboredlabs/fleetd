// A person's GitHub refresh token is spent once, whoever renews it: two instances, the sweep, a launch. Each test
// forces one interleaving with gates: a caller held between reading the pair and taking the lease, GitHub answering a
// refresh slowly, a holder that died with its claim, a reconnect while a refresh is at GitHub. The stand-in rotates
// the refresh token and ends the old access token as GitHub does, and counts every refresh token spent twice.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { Deps } from "../../src/github/app.ts";
import { githubArea } from "../../src/github/area.ts";
import { account, userToken } from "../../src/github/people.ts";
import type { Instance } from "../../src/instance.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { database, instance, mcpClient, type TestDb, team, stopWith } from "../harness.ts";
import { type StandIn, standIn } from "./standin.ts";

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
let owner: Awaited<ReturnType<typeof mcpClient>>;
let deps: Deps;

/** A promise and what settles it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

beforeAll(async () => {
  db = await database();
  gh = standIn();
  deps = { endpoints: { api: gh.url, web: gh.url }, sealing: { seal, open }, sleep: async () => {}, app: gh.app };
  const areas = [githubArea(deps)];
  a = await team(db, "a");
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  const secret = `fld_${randomBytes(16).toString("hex")}`;
  const hash = new Bun.CryptoHasher("sha256").update(secret).digest("hex");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, ${ADA}, 'Ada', 'owner', ${now})`;
  await db.admin`insert into agent_keys (team_id, key_id, hash, prefix, name, grants, created_ms, kind, person_id)
    values (${a}, ${`K-${randomBytes(3).toString("hex")}`}, ${hash}, ${secret.slice(0, 8)}, ${ADA}, ${JSON.stringify([{ role: "admin", machines: "*" }])}, 0, 'human', ${ADA})`;
  owner = await mcpClient([one.httpPort, two.httpPort], "a", secret);
  await owner.call("github_connect", { code: gh.signInCode("ada-gh", VERIFIER), codeVerifier: VERIFIER, redirectUri: CALLBACK });
});
afterAll(() => stopWith(() => gh.stop(), db, one, two));

const token = (inst: Instance, d: Deps = deps) => userToken(d, inst.service, a, ADA);
const lapsed = async () => (await one.service.db.transaction(a, (tx) => account(tx, ADA)))?.lapsed === true;
const lease = () => db.admin<{ holder: string }[]>`select holder from leases where team_id = ${a} and name = ${`github.refresh:${ADA}`}`;

test("a caller that read the pair just before another's refresh committed spends nothing: it reads the renewed one", async () => {
  const before = (await token(one))?.token;
  now += INTO_MARGIN_MS;
  const [refreshed, respent] = [gh.refreshed, gh.respent];
  // Instance two reads the pair, then waits, its transaction open, before it asks for the lease.
  const reading = gate();
  const held = gate();
  let first = true;
  const gated: Deps = {
    ...deps,
    sealing: {
      seal,
      open: async (at, sealed) => {
        if (first) {
          first = false;
          reading.open();
          await held.wait;
        }
        return open(at, sealed);
      },
    },
  };
  const late = token(two, gated);
  await reading.wait;
  // Meanwhile instance one renews it, commits and lets the lease go.
  const renewed = await token(one);
  expect(renewed?.token).not.toBe(before);
  expect(await lease()).toEqual([]);
  held.open();
  // Two takes the lease, and reads under it the pair one wrote: still renewed, nothing to spend.
  expect((await late)?.token).toBe(renewed?.token as string);
  expect(gh.refreshed - refreshed).toBe(1);
  expect(gh.respent - respent).toBe(0);
  expect(await lapsed()).toBe(false);
  expect(await lease()).toEqual([]);
});

test("a reconnect while a refresh is at GitHub keeps the reconnect's pair: the refresh writes only over the one it spent", async () => {
  now += INTO_MARGIN_MS;
  const respent = gh.respent;
  const atGithub = gate();
  const slow = gate();
  gh.holdRefresh = () => {
    atGithub.open();
    return slow.wait;
  };
  const renewing = token(one);
  await atGithub.wait;
  await owner.call("github_connect", { code: gh.signInCode("ada-gh", VERIFIER), codeVerifier: VERIFIER, redirectUri: CALLBACK });
  const reconnected = [...gh.granted].at(-1) as string;
  slow.open();
  expect((await renewing)?.token).toBe(reconnected);
  // The pair kept is the reconnect's: its refresh token renews, once.
  now += INTO_MARGIN_MS;
  const renewed = await token(two);
  expect(renewed?.token).not.toBe(reconnected);
  expect(gh.respent - respent).toBe(0);
  expect(await lapsed()).toBe(false);
});

test("a removal while a refresh is at GitHub keeps its lapse: the renewed token isn't handed out", async () => {
  await owner.call("github_connect", { code: gh.signInCode("ada-gh", VERIFIER), codeVerifier: VERIFIER, redirectUri: CALLBACK });
  now += INTO_MARGIN_MS;
  const atGithub = gate();
  const slow = gate();
  gh.holdRefresh = () => {
    atGithub.open();
    return slow.wait;
  };
  const renewing = token(one);
  await atGithub.wait;
  // What people's FORGETS does in the removal's transaction.
  await db.admin`update github_accounts set data = data || '{"lapsed": true}'::jsonb where team_id = ${a} and person_id = ${ADA}`;
  slow.open();
  await expect(renewing).rejects.toThrow("connect GitHub again");
  expect(await lapsed()).toBe(true);
  expect(await lease()).toEqual([]);
});
