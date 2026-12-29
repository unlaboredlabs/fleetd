// Plan first, then the workspace's key, the same for Claude, Google and OpenAI (as the hub's Setup has it): a person's
// orders' agents start on their own plan for the provider, else on the workspace's key there when members may use it,
// and nobody picks between them. Where the key is theirs to use and held on the machine, their work goes on on it when
// the plan hits its usage limit (the launch's `keyFallback`). The members' switch is one for all three.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ClaudeRunsOn } from "fleetd/contracts";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import * as claude from "../../src/vault/claude_accounts.ts";
import * as model from "../../src/vault/model_accounts.ts";
import { key, mcpClient, project, team, type TestDb, stopCluster, startOne } from "../harness.ts";
import { clock, NOW } from "../link/fixtures.ts";

const ADA = "p_adaaaaaa";
const BO = "p_bobbbbbb";
const MACHINE = "devbox";
const PROVIDERS = ["claude", "google", "openai"] as const;
type Provider = (typeof PROVIDERS)[number];

let db: TestDb;
let one: Instance;
let acme: string;
let order: string;
let ref: { machineId: string; projectId: string };
let bo: Awaited<ReturnType<typeof mcpClient>>;
let ada: Awaited<ReturnType<typeof mcpClient>>;

const held = [{ machineId: MACHINE, fingerprint: "sha256:stand-in" }];
const at = new Date(NOW).toISOString();
const tx = <T>(f: (tx: Tx) => Promise<T>) => one.service.db.transaction(acme, f);

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one } = await startOne({ clock }));
  acme = await team(db, "acme");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${acme}, ${ADA}, 'Ada', 'owner', 0), (${acme}, ${BO}, 'Bo', 'member', 1)`;
  const made = await project(db, acme, MACHINE, "b1");
  ref = made.projectRef;
  order = made.workstreamId;
  await db.admin`update workstreams set data = data || ${{ startedBy: { personId: BO, name: "Bo" } }}::jsonb where team_id = ${acme} and n = ${Number(order.slice(1))}`;
  // Each provider: the workspace's key and Bo's own subscription, both held on the machine his order runs on.
  await tx(async (t) => {
    await claude.putHubApi(t, { sealedOn: held, updatedAt: at });
    await claude.putGeminiKey(t, { sealedOn: held, updatedAt: at });
    await claude.putOpenaiKey(t, { sealedOn: held, updatedAt: at });
    await claude.putSubscription(t, BO as never, { connectedAt: at, sealedOn: held });
    await model.putSubscription(t, "google", BO as never, { connectedAt: at, sealedOn: held });
    await model.putSubscription(t, "openai", BO as never, { connectedAt: at, sealedOn: held });
  });
  bo = await mcpClient([one.httpPort], "acme", await key(db, acme, "bo", { role: "operate", human: true, person: BO }));
  ada = await mcpClient([one.httpPort], "acme", await key(db, acme, "ada", { role: "admin", human: true, person: ADA }));
});
afterAll(() => stopCluster(db, one));

type Me = { mayUseHubApi: boolean; runsOn: ClaudeRunsOn };

/** What Bo's row shows for `provider`. */
async function shown(provider: Provider): Promise<Me> {
  const out = provider === "claude" ? await bo.call<{ me: Me }>("claude_accounts_get") : await bo.call<{ me: Me }>("model_accounts_get", { provider });
  return out.me;
}

/** The account Bo's order's agent starts on with `provider` on the machine, as a launch records it. */
const startsOn = (provider: Provider, machine = MACHINE) =>
  tx((t) => (provider === "claude" ? claude.taskAccountKey(t, ref as never, order, machine) : model.taskAccountKey(t, provider, order, machine)));

/** Whether Bo's work there goes on on the workspace's key at his plan's limit (the launch's `keyFallback`). */
const fallsBack = (provider: Provider, machine = MACHINE) => tx((t) => model.keyFallback(t, provider === "claude" ? undefined : provider, BO, machine));

/** Bo's own plan for `provider`, held where `on` says. */
const plan = (provider: Provider, on: typeof held) =>
  tx((t) =>
    provider === "claude"
      ? claude.putSubscription(t, BO as never, { connectedAt: at, sealedOn: on })
      : model.putSubscription(t, provider, BO as never, { connectedAt: at, sealedOn: on }),
  );

const own = (p: Provider) => (p === "claude" ? BO : `${p}:${BO}`);
const workspace = (p: Provider) => (p === "claude" ? "hub" : `${p}:hub`);

test("a person's agents run on their own plan first, else the workspace's key, for each provider", async () => {
  for (const p of PROVIDERS) {
    expect(await shown(p)).toMatchObject({ mayUseHubApi: true, runsOn: { kind: "account", account: { kind: "person", personId: BO } } });
    expect(await startsOn(p)).toBe(own(p));
    // Their plan isn't on this machine: the workspace's key runs it there.
    await plan(p, [{ machineId: "laptop", fingerprint: "sha256:stand-in" }]);
    expect(await startsOn(p)).toBe(workspace(p));
    await plan(p, held);
  }
});

test("the workspace's key takes over at the plan's limit only where it is the person's to use and held", async () => {
  for (const p of PROVIDERS) {
    expect(await fallsBack(p)).toBe(true);
    // A machine that doesn't hold the key.
    expect(await fallsBack(p, "laptop")).toBe(false);
  }
  expect(await ada.call("claude_settings_set", { membersUseHubApi: false })).toMatchObject({ settings: { membersUseHubApi: false } });
  try {
    for (const p of PROVIDERS) {
      expect(await fallsBack(p)).toBe(false);
      // Their plan still runs their work.
      expect(await startsOn(p)).toBe(own(p));
    }
  } finally {
    await ada.call("claude_settings_set", { membersUseHubApi: true });
  }
});
