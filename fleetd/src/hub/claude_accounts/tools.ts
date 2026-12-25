// The Claude account tools. The hub's: claude_hub_api_set,
// claude_hub_api_remove and claude_settings_set, for an owner's or admin's device. A person's own:
// claude_signin, claude_subscription_set, claude_subscription_remove and claude_choice_set. claude_accounts_get for
// everyone, and claude_account_test for whoever may change the account it tries.
//
// A key or token comes sealed to each machine's box key; the hub relays each box to its node and records the
// fingerprint it answers. The boxes are never stored, logged or returned, and no agent key reaches these tools. Sign in
// with Claude (claude_signin) makes the person's token on one agent machine instead (node/actions/claude_signin.ts):
// the hub records that machine's fingerprint and spreads it to the others, as it does a pasted one.
import { AI_SETTINGS } from "../../shared/settings_path.ts";
import type { ClaudeAccount, ClaudeSeal, ClaudeSealedOn, ClaudeSubscription, ClaudeTest, Person } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import type { RunnerInfo } from "../../shared/sessions.ts";
import { claudeAccountOverride } from "../doctor/checks.ts";
import { linked, nodeCan, offline, sessionCall } from "../link/node_port.ts";
import type { Link } from "../link/server.ts";
import { resumeAllIntros } from "../projects/intro.ts";
import { invalidateServed } from "../projects/served.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import type { Usage } from "../usage/service.ts";
import { accountKey, accountOf, ClaudeAccountStore, newAccountId } from "./index.ts";
import { accountRemoved, activePeople, administrator, me as person, refOf, RUNS_ON_GONE } from "./people.ts";
import { signedInAgain } from "../leads/signed_in.ts";
import { CAP_CLAUDE_ACCOUNTS, checkSeals } from "./setup.ts";
import { spread } from "./spread.ts";
import { CAP_ACCOUNT_SLOTS, CAP_CLAUDE_KEY_TRIAL, CAP_CLAUDE_SIGNIN, CAP_CLAUDE_TOKEN_TRIAL } from "../../shared/node_link.ts";
import { KEY_REFUSED, KEY_REFUSED_FIX, plainRefusal, TOKEN_REFUSED, TOKEN_REFUSED_FIX } from "./refusal.ts";
import { endpointProblem } from "../../shared/model_endpoint.ts";

export { CAP_CLAUDE_ACCOUNTS, checkSeals } from "./setup.ts";

const STARTED_NEXT = "Agents started from now on run this way; a running agent keeps the account it started on.";

/** Where each person's Sign in with Claude waits for its code: the machine it started on and the account it signs in,
 * by person. */
const signinWaiting = (hub: Hub) => hub.area("claude_signin_waiting", () => new Map<string, { machine: string; account: ClaudeAccount }>());
/** A person's account other than their first is kept only by a node that keeps several per person. */
const slotReady = (hub: Hub, m: string, account: ClaudeAccount) => account.kind === "hub" || account.accountId === undefined || nodeCan(hub, m, CAP_ACCOUNT_SLOTS);
const signinReady = (hub: Hub, m: string, account: ClaudeAccount) => linked(hub, m) && nodeCan(hub, m, CAP_CLAUDE_SIGNIN) && slotReady(hub, m, account);

/** The account of `p` a call names: a new one (`add`), one of theirs (`accountId`), else their first. */
function named(p: Person, input: Record<string, unknown>, store?: ClaudeAccountStore): ClaudeAccount {
  const first: ClaudeAccount = { kind: "person", personId: p.personId };
  if (input.add === true) {
    if (input.accountId !== undefined) throw new ToolError("invalid", "Give add or accountId, not both.");
    return { ...first, accountId: newAccountId(p.personId) };
  }
  const id = input.accountId;
  if (id === undefined) return store?.setup().accountsOf(p.personId)[0] ?? first;
  if (id === p.personId) return first;
  if (typeof id !== "string" || !accountOf(p.personId, id)) throw new ToolError("invalid", `${String(id)} isn't one of your Claude accounts.`, `Open ${AI_SETTINGS} to see your accounts.`);
  return { ...first, accountId: id };
}
const SIGN_IN_AGAIN = "Press Sign in with Claude again.";

/** The machine a Sign in with Claude runs on: the one asked for, else one already holding the person's subscription,
 * else the first agent machine online that can. */
function signinMachine(hub: Hub, account: ClaudeAccount, held: ClaudeSealedOn[], asked: unknown): string {
  const machines = store(hub).machinesList().filter((x) => x.agentsMac !== true);
  const tooOld = (m: string) =>
    new ToolError("invalid", `fleetd on ${m} is too old to sign in with Claude.`, `Update fleetd on ${m}, or paste a token instead (Claude's menu in ${AI_SETTINGS}).`);
  if (asked !== undefined) {
    const m = typeof asked === "string" ? machines.find((x) => x.machineId === asked)?.machineId : undefined;
    if (m === undefined) throw new ToolError("invalid", `${String(asked)} isn't a machine agents run on in this workspace.`);
    if (!linked(hub, m)) throw offline(m);
    if (!signinReady(hub, m, account)) throw tooOld(m);
    return m;
  }
  const found = [...held.map((x) => x.machineId), ...machines.map((x) => x.machineId)].find((m) => signinReady(hub, m, account));
  if (found !== undefined) return found;
  const online = machines.find((x) => linked(hub, x.machineId));
  if (online) throw tooOld(online.machineId);
  throw new ToolError("machine_offline", "No machine that runs agents is online to sign in on.", "Start a node, then sign in again.");
}

export function register(tools: Registry): void {
  tools.add("claude_accounts_get", (hub, caller) => {
    requireRole(caller, "read");
    const setup = accounts(hub).setup();
    const admin = administrator(hub, caller) !== undefined;
    let mine: Person | undefined;
    try {
      mine = me(hub, caller);
    } catch {
      mine = undefined;
    }
    return {
      leadsRunOn: setup.runsOn({ hub: true }),
      ...(setup.hubApi ? { hubApi: setup.hubApi } : {}),
      settings: setup.settings,
      ...(mine ? { me: setup.person(mine) } : {}),
      people: admin ? activePeople(hub.db.conn).map((p) => setup.person(p)) : [],
    };
  });

  tools.add("claude_hub_api_set", async (hub, caller, input) => {
    const by = requireAdministrator(hub, caller);
    const seals = checkSeals(input.sealed ?? []);
    const endpoint = input.endpoint;
    const problem = endpoint === undefined ? undefined : endpointProblem(endpoint);
    if (problem) throw new ToolError("invalid", `The endpoint ${problem}.`);
    const s = accounts(hub);
    const before = s.hubApi();
    if (seals.length === 0 && !before) {
      throw new ToolError("invalid", "The workspace has no API key to keep.", "Paste the key: the app seals it to each machine.");
    }
    // A key Claude refuses is never saved: no machine gets it, and the one before it stays (S3 of the Nov 26 sweep).
    if (seals.length > 0 && (await keyRefused(hub, seals, endpoint))) throw new ToolError("invalid", KEY_REFUSED, KEY_REFUSED_FIX);
    const release = hub.peek<Link>("link")?.deferReadyUntilAccountSaved(seals.map((seal) => seal.machineId));
    try {
      const [held, problems] = await relay(hub, { kind: "hub" }, seals, endpoint, before?.sealedOn ?? []);
      if (held.length === 0) throw noneTook(problems);
      // A new key or endpoint was never tried.
      const api = {
        ...(endpoint !== undefined ? { endpoint } : {}),
        sealedOn: held,
        updatedAt: isoMs(hub.clock.now()),
        updatedBy: refOf(by),
      };
      s.putHubApi(api);
      // A lead Claude refused for its sign-in carries on with this one.
      signedInAgain(hub);
      // A machine the app didn't seal to (one joined since its list was read) gets it from one that holds it.
      void spread(hub);
      return {
        hubApi: api,
        missingOn: missingOn(hub, api.sealedOn),
        next: withProblems(`${STARTED_NEXT} Press Test to try it with one tiny claude call.`, problems),
      };
    } finally {
      release?.();
    }
  });

  tools.add("claude_hub_api_remove", async (hub, caller) => {
    requireAdministrator(hub, caller);
    const s = accounts(hub);
    const before = s.hubApi();
    if (before) {
      s.removeHubApi();
      await forget(hub, { kind: "hub" }, before.sealedOn.map((x) => x.machineId));
      // A lead Claude refused on the key carries on with what it runs on now (the owner's subscription, the machine's
      // own login), as on a key saved; once, so one that is refused again waits for the next change.
      signedInAgain(hub);
    }
    return {
      ok: true,
      next:
        "Each person's work runs on their own subscription from its next start, and waits until they have one; work " +
        "nobody asked for runs on the workspace owner's, else each machine's own login.",
    };
  });

  tools.add("claude_settings_set", (hub, caller, input) => {
    requireAdministrator(hub, caller);
    if (typeof input.membersUseHubApi !== "boolean") throw new ToolError("invalid", "membersUseHubApi is true or false.");
    const s = accounts(hub);
    s.setSettings({ membersUseHubApi: input.membersUseHubApi });
    return { settings: s.settings(), next: STARTED_NEXT };
  });

  tools.add("claude_subscription_set", async (hub, caller, input) => {
    const p = me(hub, caller);
    const seals = checkSeals(input.sealed ?? []);
    const s = accounts(hub);
    const target = named(p, input, s);
    const before = s.subscription(accountKey(target));
    if (target.kind === "person" && target.accountId !== undefined && input.add !== true && !before) throw notYours(target.accountId);
    const account = !before && accountKey(target) === p.personId && seals.every(({ machineId }) => nodeCan(hub, machineId, CAP_ACCOUNT_SLOTS))
      ? named(p, { add: true }) : target;
    // A token Claude refuses is never saved: no machine gets it, and the one before it stays.
    if (seals.length > 0 && (await tokenRefused(hub, account, seals))) throw new ToolError("invalid", TOKEN_REFUSED, TOKEN_REFUSED_FIX);
    const [held, problems] = await relay(hub, account, seals, undefined, before?.sealedOn ?? []);
    if (held.length === 0) throw noneTook(problems);
    const same = before?.sealedOn.some((old) => held.some((seal) => seal.fingerprint === old.fingerprint));
    const subscription = { sealedOn: held, connectedAt: same && before ? before.connectedAt : isoMs(hub.clock.now()) };
    s.putSubscription(accountKey(account), subscription);
    if (!same && (before || accountKey(account) === p.personId)) await hub.peek<Usage>("usage")?.reconnected(accountKey(account));
    // A lead Claude refused for its sign-in carries on with this one.
    signedInAgain(hub);
    void spread(hub);
    return {
      me: s.setup().person(p),
      missingOn: missingOn(hub, subscription.sealedOn),
      next: withProblems(`${STARTED_NEXT} Press Test to try it with one tiny claude call.`, problems),
    };
  });

  tools.add("claude_signin", async (hub, caller, input) => {
    const p = me(hub, caller);
    const code = typeof input.code === "string" ? input.code.trim() : undefined;
    if (code === "") throw new ToolError("invalid", "The code is empty: paste the one Claude's sign-in page shows.");
    const s = accounts(hub);
    const waiting = code !== undefined ? signinWaiting(hub).get(p.personId) : undefined;
    if (code !== undefined && !waiting) throw new ToolError("invalid", "No Claude sign-in is waiting for a code.", SIGN_IN_AGAIN);
    const target = waiting?.account ?? named(p, input, s);
    const before = s.subscription(accountKey(target));
    if (target.kind === "person" && target.accountId !== undefined && input.add !== true && !before && !waiting) throw notYours(target.accountId);
    const m = waiting?.machine ?? signinMachine(hub, target, before?.sealedOn ?? [], input.machineId);
    const account = !waiting && !before && accountKey(target) === p.personId && nodeCan(hub, m, CAP_ACCOUNT_SLOTS)
      ? named(p, { add: true }) : target;
    const key = accountKey(account);
    if (!signinReady(hub, m, account)) throw new ToolError("machine_offline", `${m} went offline before the sign-in ended.`, `${SIGN_IN_AGAIN.slice(0, -1)} while ${m} is online.`);
    const attempt = waiting ?? { machine: m, account };
    signinWaiting(hub).set(p.personId, attempt);
    const out = await sessionCall(hub, m, { op: "claude_signin", personId: key, ...(code !== undefined ? { code } : {}) });
    if (signinWaiting(hub).get(p.personId) !== attempt) throw new ToolError("invalid", "That sign-in was cancelled.");
    if (code === undefined) {
      if (typeof out.loginUrl !== "string") throw new ToolError("failed", `${m} gave no page to sign in at.`, SIGN_IN_AGAIN);
      return {
        loginUrl: out.loginUrl,
        next: "Open loginUrl and sign in with your Claude account; then call claude_signin again with the code the page shows. The sign-in waits 10 minutes.",
      };
    }
    signinWaiting(hub).delete(p.personId);
    const fingerprint = fingerprintOf(out);
    if (fingerprint === undefined) throw new ToolError("failed", `${m} kept no subscription.`, SIGN_IN_AGAIN);
    // A new token replaces the one before everywhere: the other machines forget theirs, then get this one.
    const others = (before?.sealedOn ?? []).filter((x) => x.machineId !== m).map((x) => x.machineId);
    const same = before?.sealedOn.some((seal) => seal.fingerprint === fingerprint);
    const subscription: ClaudeSubscription = { sealedOn: [{ machineId: m, fingerprint }], connectedAt: same && before ? before.connectedAt : isoMs(hub.clock.now()), signedIn: true };
    s.putSubscription(key, subscription);
    if (!same && (before || key === p.personId)) await hub.peek<Usage>("usage")?.reconnected(key);
    // A lead Claude refused for its sign-in carries on with this one.
    signedInAgain(hub);
    await forget(hub, account, others);
    void spread(hub);
    return { signedIn: true, me: s.setup().person(p), missingOn: missingOn(hub, subscription.sealedOn), next: STARTED_NEXT };
  });

  tools.add("claude_subscription_remove", async (hub, caller, input) => {
    const p = me(hub, caller);
    const s = accounts(hub);
    const account = named(p, input, s);
    const pending = signinWaiting(hub).get(p.personId);
    if (pending && accountKey(pending.account) === accountKey(account)) signinWaiting(hub).delete(p.personId);
    const before = s.subscription(accountKey(account));
    if (before) {
      s.removeSubscription(accountKey(account));
      await forget(hub, account, before.sealedOn.map((x) => x.machineId));
      accountRemoved(hub, refOf(p), "Claude subscription");
      signedInAgain(hub);
    }
    return { me: s.setup().person(p), next: STARTED_NEXT };
  });

  // Runs on went with Settings › AI: an older app still sends it, and nothing is kept.
  tools.add("claude_choice_set", (hub, caller) => {
    const p = me(hub, caller);
    return { me: accounts(hub).setup().person(p), next: RUNS_ON_GONE };
  });

  tools.add("claude_account_test", async (hub, caller, input) => {
    const s = accounts(hub);
    let account: ClaudeAccount;
    let held: ClaudeSealedOn[];
    if (input.account === "hub_api") {
      requireAdministrator(hub, caller);
      const api = s.hubApi();
      if (!api) throw new ToolError("not_found", "The workspace has no API key.", "Save one first with claude_hub_api_set.");
      [account, held] = [{ kind: "hub" }, api.sealedOn];
    } else if (input.account === "mine") {
      const p = me(hub, caller);
      const mine = input.accountId === undefined ? s.setup().accountsOf(p.personId)[0] : named(p, input);
      const subscription = mine && s.subscription(accountKey(mine));
      if (!mine || !subscription) {
        throw new ToolError("not_found", "You have no subscription connected.", `Sign in with Claude in ${AI_SETTINGS}, then test it.`);
      }
      [account, held] = [mine, subscription.sealedOn];
    } else {
      throw new ToolError("invalid", "account is hub_api or mine.");
    }
    const tried = await testAccount(hub, account, held, input.machineId);
    return {
      test: tried,
      ...(!tried.ok
        ? {
            next:
              account.kind === "hub"
                ? "Check the key and endpoint, then save them again."
                : `Sign in with Claude again in ${AI_SETTINGS}, or paste a new token from its menu.`,
          }
        : {}),
    };
  });
}

/**
 * One tiny claude call on `account` on a machine holding it (`asked`, else the first online), kept as the account's
 * last Test, which its doctor check reads. Throws a ToolError when no machine holding it is online.
 */
export async function testAccount(hub: Hub, account: ClaudeAccount, held: ClaudeSealedOn[], asked?: string): Promise<ClaudeTest> {
  const s = accounts(hub);
  const machineId = holding(hub, held, asked, "No machine holding it is online to test it on.", "Start a node, then test again.");
  const [out, override] = await Promise.all([sessionCall(hub, machineId, { op: "claude_account_test", account }), overriding(hub, machineId)]);
  if (account.kind === "hub") invalidateServed(hub, "claude");
  // The machine's own claude settings replace the account there: a Test that worked tried them, not the account.
  const ok = out.ok === true && override === undefined;
  const said = [typeof out.error === "string" ? plainRefusal(out.error, account.kind) : undefined, override].filter((x) => x !== undefined).join(" ") || undefined;
  const tried: ClaudeTest = { at: isoMs(hub.clock.now()), machineId, ok, ...(!ok && said !== undefined ? { error: said } : {}) };
  // Recorded on the account as it is now; one replaced or removed meanwhile keeps its own.
  if (account.kind === "hub") {
    const api = s.hubApi();
    if (api) s.putHubApi({ ...api, lastTest: tried });
  } else {
    const sub = s.subscription(accountKey(account));
    if (sub) s.putSubscription(accountKey(account), { ...sub, lastTest: tried });
  }
  // What the account's refusal stopped goes on now, not at its next try.
  if (ok) void hub.peek<Usage>("usage")?.stopsAgain().catch((error) => console.warn("usage: stopped work wasn't tried again:", error));
  // A new bot's intro held for want of a working Claude starts now.
  if (ok) void resumeAllIntros(hub).catch((error) => console.warn("intros: not started:", error));
  return tried;
}

export { KEY_REFUSED, KEY_REFUSED_FIX, plainRefusal, TOKEN_REFUSED, TOKEN_REFUSED_FIX } from "./refusal.ts";

/**
 * Whether the endpoint refuses the key in `seals` (401 or 403), tried once on the first machine that can try a key it
 * doesn't keep. Anything else (no such machine, no answer, a gateway with no model list) is no refusal: the key is
 * saved as before, and its Test says more.
 */
async function keyRefused(hub: Hub, seals: ClaudeSeal[], endpoint: string | undefined): Promise<boolean> {
  const seal = seals.find((x) => readyOk(hub, x.machineId) && nodeCan(hub, x.machineId, CAP_CLAUDE_KEY_TRIAL));
  if (!seal) return false;
  try {
    const out = await sessionCall(hub, seal.machineId, { op: "claude_account_test", account: { kind: "hub" }, trial: { sealed: seal.sealed, ...(endpoint !== undefined ? { endpoint } : {}) } });
    return out.refused === true;
  } catch {
    return false;
  }
}

/**
 * Whether Claude refuses the subscription token in `seals` (401 or 403), tried once on the first machine that can try
 * a token it doesn't keep. Anything else (no such machine, no answer) is no refusal: the token is saved as before, and
 * its Test says more.
 */
async function tokenRefused(hub: Hub, account: ClaudeAccount, seals: ClaudeSeal[]): Promise<boolean> {
  const seal = seals.find((x) => readyOk(hub, x.machineId) && nodeCan(hub, x.machineId, CAP_CLAUDE_TOKEN_TRIAL));
  if (!seal) return false;
  try {
    const out = await sessionCall(hub, seal.machineId, { op: "claude_account_test", account, trial: { sealed: seal.sealed } });
    return out.refused === true;
  } catch {
    return false;
  }
}

/** What claude_account_override warns of on the machine, with its fix; none when its settings override nothing or its
 * runner can't be read. */
async function overriding(hub: Hub, machineId: string): Promise<string | undefined> {
  let info: RunnerInfo;
  try {
    const out = await sessionCall(hub, machineId, { op: "runner_info" });
    if (out.kind !== "runner_info") return undefined;
    info = out as unknown as RunnerInfo;
  } catch {
    return undefined;
  }
  const check = claudeAccountOverride(machineId, info, true);
  if (check?.status !== "warn") return undefined;
  return check.fix?.kind === "manual" ? `${check.message} ${check.fix.label}.` : check.message;
}

export const accounts = (hub: Hub) => hub.area("claude_accounts", (h) => new ClaudeAccountStore(h.db));

function requireAdministrator(hub: Hub, caller: Caller): Person {
  const admin = administrator(hub, caller);
  if (!admin) {
    throw new ToolError(
      "forbidden",
      "Only the workspace's owners and admins set up the workspace's Claude API configuration.",
      "Ask an owner or admin; they set it on the Workspace pages of the app's Settings.",
    );
  }
  return admin;
}

const me = (hub: Hub, caller: Caller) =>
  person(
    hub,
    caller,
    new ToolError(
      "forbidden",
      "Only a person connects their own Claude, from one of their own devices.",
      "Open Settings › AI & models in the desktop app.",
    ),
  );


/** The node can take the account's secret: online and new enough. */
function nodeReady(hub: Hub, m: string): void {
  if (!linked(hub, m)) throw offline(m);
  if (!nodeCan(hub, m, CAP_CLAUDE_ACCOUNTS)) {
    throw new ToolError("invalid", `fleetd on ${m} is too old to run work on a Claude account.`, `Update fleetd on ${m}, then try again.`);
  }
}

const readyOk = (hub: Hub, m: string) => {
  try {
    nodeReady(hub, m);
    return true;
  } catch {
    return false;
  }
};

/** The machine a secret is tested on: the one asked for, which must hold it, else the first online. */
function holding(hub: Hub, held: ClaudeSealedOn[], asked: string | undefined, none: string, fix: string): string {
  let m: string;
  if (asked !== undefined) {
    if (!held.some((s) => s.machineId === asked)) {
      throw new ToolError("invalid", `${asked} doesn't hold it.`, `Save it again while ${asked} is online.`);
    }
    m = asked;
  } else {
    const ids = held.map((s) => s.machineId);
    const found = ids.find((x) => readyOk(hub, x));
    if (found === undefined) throw new ToolError("machine_offline", none, fix);
    m = found;
  }
  nodeReady(hub, m);
  return m;
}

/** Machines that run agents and don't hold the account: none of its work runs there. */
const missingOn = (hub: Hub, held: ClaudeSealedOn[]) =>
  store(hub)
    .machinesList()
    .map((m) => m.machineId)
    .filter((m) => !held.some((s) => s.machineId === m));

const withProblems = (next: string, problems: string[]) => (problems.length > 0 ? `${next} ${problems.join(" ")}` : next);

const noneTook = (problems: string[]) =>
  new ToolError("failed", `No machine took it. ${problems.join(" ")}`, "Seal it to the machines while they are online, then save again.");

const fingerprintOf = (out: Record<string, unknown>) => (typeof out.fingerprint === "string" ? out.fingerprint : undefined);

/**
 * Puts `account`'s secret on the machines: each of `seals`, or with none the value each machine in `before` already
 * holds, with `endpoint` as it is now. Every other machine in `before` forgets it.
 */
const relay = (hub: Hub, account: ClaudeAccount, seals: ClaudeSeal[], endpoint: string | undefined, before: ClaudeSealedOn[]) =>
  relaySecret(hub, claudeSecret(account), seals, endpoint, before);

/** One secret the nodes keep: the session call that keeps it (`set`) or forgets it (none), and which nodes can. */
export type NodeSecret = { call: (set?: Record<string, unknown>) => { op: string } & Record<string, unknown>; ready: (hub: Hub, m: string) => void };

const claudeSecret = (account: ClaudeAccount): NodeSecret => ({
  call: (set) => ({ op: "claude_account_secret", account, ...(set === undefined ? {} : { set }) }),
  ready: (hub, m) => {
    nodeReady(hub, m);
    if (!slotReady(hub, m, account)) throw new ToolError("invalid", `fleetd on ${m} is too old to keep more than one Claude account per person.`, `Update fleetd on ${m}, then try again.`);
  },
});

/** relay for any secret the nodes keep (a Claude account, the team's Gemini key). */
export async function relaySecret(
  hub: Hub,
  secret: NodeSecret,
  seals: ClaudeSeal[],
  endpoint: string | undefined,
  before: ClaudeSealedOn[],
): Promise<[ClaudeSealedOn[], string[]]> {
  const held: ClaudeSealedOn[] = [];
  const problems: string[] = [];
  const on = endpoint !== undefined ? { endpoint } : {};
  const sends: [string, Record<string, unknown>][] =
    seals.length === 0 ? before.map((s) => [s.machineId, on]) : seals.map((s) => [s.machineId, { sealed: s.sealed, ...on }]);
  const outcomes = await Promise.all(
    sends.map(async ([m, set]): Promise<{ ok?: ClaudeSealedOn; problem?: string }> => {
      try {
        secret.ready(hub, m);
      } catch (e) {
        return { problem: (e as Error).message };
      }
      try {
        const fingerprint = fingerprintOf(await sessionCall(hub, m, secret.call(set)));
        if (fingerprint !== undefined) return { ok: { machineId: m, fingerprint } };
        return { problem: `${m} kept nothing.` };
      } catch (e) {
        return { problem: `${m}: ${(e as Error).message}` };
      }
    }),
  );
  for (const r of outcomes) {
    if (r.ok) held.push(r.ok);
    else if (r.problem !== undefined) problems.push(r.problem);
  }
  const now = new Set(held.map((s) => s.machineId));
  await forgetSecret(hub, secret, before.map((s) => s.machineId).filter((m) => !now.has(m)));
  held.sort((a, b) => (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0));
  return [held, problems];
}

/** Each online node of `machines` forgets the account's secret. One offline keeps it unused. */
export const forget = (hub: Hub, account: ClaudeAccount, machines: string[]): Promise<void> =>
  forgetSecret(hub, claudeSecret(account), machines, `Claude account ${accountKey(account)}`);

/** forget for any secret the nodes keep. */
export async function forgetSecret(hub: Hub, secret: NodeSecret, machines: string[], what = "a secret"): Promise<void> {
  await Promise.all(
    machines.map(async (m) => {
      try {
        secret.ready(hub, m);
      } catch {
        return;
      }
      try {
        await sessionCall(hub, m, secret.call());
      } catch (e) {
        console.warn(`${what} not forgotten on ${m}:`, (e as Error).message);
      }
    }),
  );
}

/** Forgets each of a removed person's accounts everywhere (`person_remove`): nobody's work runs on them again. */
export async function forgetPerson(hub: Hub, personId: string): Promise<void> {
  const s = accounts(hub);
  signinWaiting(hub).delete(personId);
  await Promise.all(
    s
      .setup()
      .accountsOf(personId)
      .map(async (account) => {
        const held = s.subscription(accountKey(account))?.sealedOn;
        if (!held) return;
        await forget(hub, account, held.map((x) => x.machineId));
        s.removeSubscription(accountKey(account));
      }),
  );
}

const notYours = (id: string) => new ToolError("not_found", `${id} isn't one of your Claude accounts.`, `Open ${AI_SETTINGS} to see your accounts.`);
