// The Claude account tools (the hub's claude_accounts/tools.ts). The team's: claude_hub_api_set,
// claude_hub_api_remove and claude_settings_set, for an owner's or admin's device. A person's own:
// claude_subscription_set, claude_signin, claude_subscription_remove and claude_choice_set. claude_accounts_get for
// everyone, and claude_account_test for whoever may change the account it tries.
//
// A key or token comes sealed to each machine's box key; the service relays each box to its node and records the
// fingerprint it answers. The boxes are never stored, logged or returned, and no agent key reaches these tools.
//
// A tool that asks a node holds no transaction while it waits (`outside`): it checks who asks and reads what is
// kept in one, asks, and writes what the nodes answered in another, as the hub does around its own awaits.
import type { ClaudeAccount, ClaudeSeal, ClaudeSealedOn, ClaudeSubscription, ClaudeTest, Person } from "fleetd/contracts";
import { KEY_REFUSED, KEY_REFUSED_FIX, TOKEN_REFUSED, TOKEN_REFUSED_FIX } from "fleetd/hub/claude_accounts/refusal";
import { CAP_CLAUDE_ACCOUNTS, checkSeals } from "fleetd/hub/claude_accounts/setup";
import { claudeAccountOverride } from "fleetd/hub/doctor/entry";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { endpointProblem } from "fleetd/shared/model_endpoint";
import { CAP_CLAUDE_KEY_TRIAL, CAP_CLAUDE_SIGNIN, CAP_CLAUDE_TOKEN_TRIAL } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { RunnerInfo } from "fleetd/shared/sessions";
import { administers } from "fleetd/hub/people/roles";
import { allowsEverywhere, type Area, type Call, type Caller, eventsFirst, isHuman, outside, type Tx } from "../area.ts";
import { labelled, REMOVED } from "../seeing.ts";
import { machineIds, machineLink } from "../link/area.ts";
import { hostedClaudeSignin } from "../machines/join.ts";
import { ownRunners } from "../machines/own_runners.ts";
import { announce } from "../people/events.ts";
import { machineSignins } from "../plugs/own.ts";
import { signedInAgain } from "../leads/signed_in.ts";
import { getPerson, refOf } from "../people/store.ts";
import { administrator } from "../people/tools.ts";
import * as accounts from "./claude_accounts.ts";
import { plainRefusal, tested } from "./account_stop.ts";
import { toMachines } from "./claude_runner.ts";
import { resumeLater } from "../projects/intro.ts";
import { signinsChanged } from "../tasks/signed_out.ts";
import { invalidateServed } from "../projects/models.ts";
import { sessionCall } from "./node.ts";
import { reconnected } from "../tasks/usage/usage.ts";
import * as slots from "./account_slots.ts";

const STARTED_NEXT = "Agents started from now on run this way; a running agent keeps the account it started on.";

/**
 * The caller's own subscription connected from `seals` (its token sealed to each machine's box key): relayed to each
 * machine, which keeps it, and recorded with what each holds. claude_subscription_set's, and Sign in with Claude's on
 * fleetd's computers (claude_signin, src/machines/join.ts), which seal the token they made (`signedIn`).
 */
export async function connectSubscription(out: Out, seals: ClaudeSeal[], input: { add?: true; accountId?: string } = {}, pending?: slots.Pending) {
  const { p, slot, seen } = await within(out, async (tx) => {
    const p = await me(tx, out.caller);
    const slot = pending?.slot ?? await slots.connect(tx, await accounts.setup(tx), p.personId, input, seals.map(seal => seal.machineId));
    return { p, slot, seen: await accounts.seen(tx, slot) };
  });
  const account = slots.ownAccount(p.personId, slot);
  // A pasted token Claude refuses is never saved either, where the team's own machines can say so (the hub's tokenRefused).
  if (machineSignins() && !pending && (await refused(out, account, seals, undefined))) throw new ToolError("invalid", TOKEN_REFUSED, TOKEN_REFUSED_FIX);
  const look = async (tx: Tx) => (await eventsFirst(tx), await accounts.seen(tx, slot, true));
  const saved = await relaySaved(out, { ...sentTo(account), seals, seen, look }, async (tx, { held, problems, moved, again }) => {
    if (moved) return undefined;
    if (pending && !again) await slots.completed(tx, "claude", p.personId, pending);
    const was = await accounts.subscription(tx, slot, true);
    const same = was?.sealedOn.some(old => held.some(seal => seal.fingerprint === old.fingerprint));
    const subscription: ClaudeSubscription = { sealedOn: held, connectedAt: same && was ? was.connectedAt : isoMs(out.clock.now()), ...(pending ? { signedIn: true as const } : {}) };
    await accounts.putSubscription(tx, slot, subscription);
    if (!same) await reconnected({ ...out, tx }, slot);
    await signinsChanged(tx);
    return {
      me: (await accounts.setup(tx)).person(p),
      missingOn: await missingOn(tx, subscription.sealedOn),
      next: withProblems(`${STARTED_NEXT} Press Test to try it with one tiny claude call.`, problems),
    };
  });
  // A lead Claude refused for its sign-in carries on with this one, once the hosted runner holds it too.
  void toMachines(out).finally(() => signedInAgain(out));
  return saved;
}

/** How long a Sign in with Claude waits for its code (the hub's and fleetd's computers' 10 minutes). */
const SIGNIN_WAIT_MS = 10 * 60_000;
const SIGN_IN_AGAIN = "Press Sign in with Claude again.";
const SIGNIN_NEXT = "Open loginUrl and sign in with your Claude account; then call claude_signin again with the code the page shows. The sign-in waits 10 minutes.";

/** A computer of the team's can sign in with Claude: linked, and its node new enough. */
async function signinReady(tx: Tx, m: string): Promise<boolean> {
  const link = await machineLink(tx, m);
  return link?.linked === true && link.capabilities.includes(CAP_CLAUDE_SIGNIN);
}

/** The machine a Sign in with Claude runs on: fleetd's computers, unless the person asked for a computer of the
 * team's that runs agents. */
async function signinMachine(tx: Tx, asked: unknown): Promise<string> {
  if (asked === undefined || asked === null || asked === RUNNER_ID) return RUNNER_ID;
  if (typeof asked !== "string" || !(await ownRunners(tx)).includes(asked)) throw new ToolError("invalid", `${String(asked)} isn't a machine agents run on in this workspace.`);
  const link = await machineLink(tx, asked);
  if (!link?.linked) throw new ToolError("machine_offline", `${asked} is offline.`, `Sign in again while ${asked} is online.`);
  if (!link.capabilities.includes(CAP_CLAUDE_SIGNIN)) {
    throw new ToolError("invalid", `fleetd on ${asked} is too old to sign in with Claude.`, `Update fleetd on ${asked}, or paste a token instead (Claude's menu in Settings › AI & models).`);
  }
  return asked;
}

/** A call with no transaction of its own: an `outside` tool's. */
export type Out = Omit<Call, "tx">;
export const within = <T>({ service, team }: Out, work: (tx: Tx) => Promise<T>): Promise<T> => service.db.transaction(team, work);

async function requireAdministrator(tx: Tx, caller: Caller): Promise<Person> {
  const admin = await administrator(tx, caller);
  if (!admin) {
    throw new ToolError(
      "forbidden",
      "Only the workspace's owners and admins set up the workspace's Claude API configuration.",
      "Ask an owner or admin; they set it on the Workspace pages of the app's Settings.",
    );
  }
  return admin;
}

/** The person behind a human key, still on the team: only a person keeps an account of their own. */
export async function person(tx: Tx, caller: Caller): Promise<Person | undefined> {
  const p = isHuman(caller) && caller.person ? await getPerson(tx, caller.person.personId) : undefined;
  return p && p.removedAt === undefined ? p : undefined;
}

async function me(tx: Tx, caller: Caller): Promise<Person> {
  const p = await person(tx, caller);
  if (!p) {
    throw new ToolError(
      "forbidden",
      "Only a person connects their own Claude, from one of their own devices.",
      "Open Settings › AI & models in the desktop app.",
    );
  }
  return p;
}

/** The node can take the account's secret: online and new enough. */
const nodeReady = (tx: Tx, m: string) => accounts.claudeSecret({ kind: "hub" }).ready(tx, m);

const readyOk = async (tx: Tx, m: string) => (await accounts.nodeAccounts(tx, m)) === "runs";

/** The machine a secret is tested on: the one asked for, which must hold it, else the first online. */
async function holding(tx: Tx, held: ClaudeSealedOn[], asked: string | undefined): Promise<string> {
  let m: string | undefined;
  if (asked !== undefined) {
    if (!held.some((s) => s.machineId === asked)) {
      throw new ToolError("invalid", `${asked} doesn't hold it.`, `Save it again while ${asked} is online.`);
    }
    m = asked;
  } else {
    // A computer of the team's first, which tries it with its own Claude Code; the hosted runner asks its endpoint.
    for (const s of [...held].sort((a, b) => Number(a.machineId === RUNNER_ID) - Number(b.machineId === RUNNER_ID))) {
      if (await readyOk(tx, s.machineId)) {
        m = s.machineId;
        break;
      }
    }
    if (m === undefined) throw new ToolError("machine_offline", "No machine holding it is online to test it on.", "Start a node, then test again.");
  }
  await nodeReady(tx, m);
  return m;
}

/** Machines that run agents and don't hold the account: none of its work runs there. */
export const missingOn = async (tx: Tx, held: ClaudeSealedOn[]) => (await machineIds(tx)).filter((m) => !held.some((s) => s.machineId === m));

export const withProblems = (next: string, problems: string[]) => (problems.length > 0 ? `${next} ${problems.join(" ")}` : next);

export const noneTook = (problems: string[]) =>
  new ToolError("failed", `No machine took it. ${problems.join(" ")}`, "Seal it to the machines while they are online, then save again.");

const fingerprintOf = (out: Record<string, unknown>) => (typeof out.fingerprint === "string" ? out.fingerprint : undefined);

/**
 * Puts `secret` on the machines: each of `seals`, or with none the value each machine in `before` already holds, with
 * `endpoint` as it is now. Every other machine in `before` forgets it, once one took the new one: where none did, the
 * one before stays in use.
 */
export async function relay(out: Out, secret: accounts.NodeSecret, seals: ClaudeSeal[], endpoint: string | undefined, before: ClaudeSealedOn[], what: string): Promise<[ClaudeSealedOn[], string[]]> {
  const held: ClaudeSealedOn[] = [];
  const problems: string[] = [];
  const on = endpoint !== undefined ? { endpoint } : {};
  const sends: [string, Record<string, unknown>][] =
    seals.length === 0 ? before.map((s) => [s.machineId, on]) : seals.map((s) => [s.machineId, { sealed: s.sealed, ...on }]);
  for (const [m, set] of sends) {
    try {
      await within(out, (tx) => secret.ready(tx, m));
    } catch (e) {
      if (!(e instanceof ToolError)) throw e;
      problems.push(e.message);
      continue;
    }
    try {
      const fingerprint = fingerprintOf(await sessionCall(out, m, secret.call(set)));
      if (fingerprint !== undefined) held.push({ machineId: m, fingerprint });
      else problems.push(`${m} kept nothing.`);
    } catch (e) {
      problems.push(`${m}: ${(e as Error).message}`);
    }
  }
  if (held.length === 0) return [held, problems];
  const now = new Set(held.map((s) => s.machineId));
  await accounts.forgetSecret(
    out,
    secret,
    before.map((s) => s.machineId).filter((m) => !now.has(m)),
    what,
  );
  held.sort((a, b) => (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0));
  return [held, problems];
}

/**
 * `relay`, then `write` in one transaction. Until that commits, a pass (./secret_spread.ts, ./claude_runner.ts) still
 * brings what the row says: the old key or address can reach a machine after this save did, and be recorded as the one
 * it should hold. The row then `moved` since the save read it, so `write` answers undefined, having written nothing, and
 * the save is sent again. A pass that records after the commit finds another value in the row and brings that.
 *
 * With no row yet there is nothing a pass could move: one may still bring what was removed just before. So the first
 * save of a secret is sent once more after its row is written, and that second time goes by the row as above.
 */
export async function relaySaved<T>(
  out: Out,
  { secret, seals, endpoint, what, seen, look, none = noneTook }: {
    secret: accounts.NodeSecret;
    seals: ClaudeSeal[];
    endpoint?: string;
    what: string;
    /** The row as the save first read it. */
    seen: accounts.Seen;
    /** The row now, locked until the transaction ends; the events counter first, where `write` adds an event. */
    look: (tx: Tx) => Promise<accounts.Seen>;
    none?: (problems: string[]) => ToolError;
  },
  write: (tx: Tx, sent: { held: ClaudeSealedOn[]; problems: string[]; before: ClaudeSealedOn[]; moved: boolean; again: boolean }) => Promise<T | undefined>,
): Promise<T> {
  let was = seen;
  let saved: T | undefined;
  for (let tries = 0; tries < 5; tries++) {
    const [held, problems] = await relay(out, secret, seals, endpoint, was.on, what);
    if (held.length === 0) {
      if (saved !== undefined) return saved;
      throw none(problems);
    }
    const { wrote, now } = await within(out, async (tx) => {
      const now = await look(tx);
      const moved = now.version !== was.version;
      if (saved !== undefined && !moved && held.length === was.on.length) return { now, wrote: saved };
      const wrote = await write(tx, { held, problems, before: was.on, moved, again: saved !== undefined });
      return { wrote, now: wrote !== undefined && was.version === undefined ? await look(tx) : now };
    });
    if (wrote !== undefined && was.version !== undefined) return wrote;
    saved = wrote ?? saved;
    was = now;
  }
  throw new ToolError("failed", "This kept changing while it was saved.", "Save it again.");
}

/** Restores the current key's endpoint on machines that a stale endpoint-only relay already updated. */
export async function reconcileEndpoint<T extends { endpoint?: string; sealedOn: ClaudeSealedOn[] }>(
  out: Out,
  secret: accounts.NodeSecret,
  read: (tx: Tx, lock?: boolean) => Promise<T | undefined>,
  put: (tx: Tx, row: T) => Promise<void>,
  machines: string[],
  endpoint: string | undefined,
  spread: () => void,
): Promise<void> {
  let pending = machines;
  let target = endpoint;
  for (let attempt = 0; attempt < 3 && pending.length > 0; attempt++) {
    const set = target !== undefined ? { endpoint: target } : {};
    const failed: string[] = [];
    for (const m of pending) {
      try {
        if (fingerprintOf(await sessionCall(out, m, secret.call(set))) === undefined) failed.push(m);
      } catch {
        failed.push(m);
      }
    }
    const next = await within(out, async (tx) => {
      const now = await read(tx, true);
      if (!now) return undefined;
      if (now.endpoint !== target) {
        return { endpoint: now.endpoint, machines: pending.filter((m) => now.sealedOn.some((s) => s.machineId === m)) };
      }
      if (failed.length > 0) {
        const rest = now.sealedOn.filter((s) => !failed.includes(s.machineId));
        if (rest.length > 0 && rest.length !== now.sealedOn.length) await put(tx, { ...now, sealedOn: rest });
      }
      return undefined;
    });
    if (!next) {
      if (failed.length > 0) spread();
      return;
    }
    pending = next.machines;
    target = next.endpoint;
  }
}

/**
 * Whether the endpoint refuses the key in `seals`, or Claude the person's token there (401 or 403), tried once on the
 * first machine that can try one it doesn't keep: a computer of the team's, or the hosted runner. Anything else (no such machine, no answer, a gateway
 * with no model list) is no refusal: the key is saved as before, and its Test says more.
 */
async function refused(out: Out, account: ClaudeAccount, seals: ClaudeSeal[], endpoint: string | undefined): Promise<boolean> {
  const tries = account.kind === "hub" ? CAP_CLAUDE_KEY_TRIAL : CAP_CLAUDE_TOKEN_TRIAL;
  const machine = await within(out, async (tx) => {
    for (const s of seals) {
      const link = await machineLink(tx, s.machineId);
      if (link?.linked && link.capabilities.includes(CAP_CLAUDE_ACCOUNTS) && link.capabilities.includes(tries)) return s;
    }
    return undefined;
  });
  if (!machine) return false;
  try {
    const trial = { sealed: machine.sealed, ...(endpoint !== undefined ? { endpoint } : {}) };
    return (await sessionCall(out, machine.machineId, { op: "claude_account_test", account, trial })).refused === true;
  } catch {
    return false;
  }
}

const sentTo = (account: ClaudeAccount) => ({ secret: accounts.claudeSecret(account), what: `Claude account ${accounts.accountKey(account)}` });

/** What claude_account_override warns of on the machine, with its fix; none when its settings override nothing or its
 * runner can't be read. */
async function overriding(out: Out, machineId: string): Promise<string | undefined> {
  let info: RunnerInfo;
  try {
    const answer = await sessionCall(out, machineId, { op: "runner_info" });
    if (answer.kind !== "runner_info") return undefined;
    info = answer as unknown as RunnerInfo;
  } catch {
    return undefined;
  }
  const check = claudeAccountOverride(machineId, info, true);
  if (check?.status !== "warn") return undefined;
  return check.fix?.kind === "manual" ? `${check.message} ${check.fix.label}.` : check.message;
}

export const tools: NonNullable<Area["tools"]> = labelled(REMOVED, ["claude_hub_api_remove", "claude_subscription_remove"], {
  claude_accounts_get: async ({ tx, caller }) => {
    const { setup, people } = await accounts.setupWithPeople(tx);
    const mine = isHuman(caller) && caller.person !== undefined ? people.find((p) => p.personId === caller.person?.personId) : undefined;
    const admin = mine !== undefined && administers(mine.role) && allowsEverywhere(caller, "admin");
    return {
      leadsRunOn: setup.runsOn({ hub: true }),
      ...(setup.hubApi ? { hubApi: setup.hubApi } : {}),
      settings: setup.settings,
      ...(mine ? { me: setup.person(mine) } : {}),
      people: admin ? people.map((p) => setup.person(p)) : [],
    } as never;
  },

  claude_hub_api_set: outside(async (out, input) => {
    const endpoint = input.endpoint;
    const { by, seals, seen } = await within(out, async (tx) => {
      const by = await requireAdministrator(tx, out.caller);
      const seals = checkSeals(input.sealed ?? []);
      const problem = endpoint === undefined ? undefined : endpointProblem(endpoint);
      if (problem !== undefined) throw new ToolError("invalid", `The endpoint ${problem}.`);
      const seen = await accounts.seen(tx, accounts.HUB);
      if (seals.length === 0 && !seen.version) {
        throw new ToolError("invalid", "The workspace has no API key to keep.", "Paste the key: the app seals it to each machine.");
      }
      return { by, seals, seen };
    });
    // A key Claude refuses is never saved: no machine gets it, and the one before it stays (the hub's keyRefused).
    if (seals.length > 0 && (await refused(out, { kind: "hub" }, seals, endpoint))) throw new ToolError("invalid", KEY_REFUSED, KEY_REFUSED_FIX);
    const look = (tx: Tx) => accounts.seen(tx, accounts.HUB, true);
    const wrote = await relaySaved(out, { ...sentTo({ kind: "hub" }), seals, endpoint, seen, look }, async (tx, { held, problems, before, moved }) => {
      if (seals.length === 0) {
        const now = await accounts.hubApi(tx, true);
        if (!now) throw new ToolError("invalid", "The workspace has no API key to keep.", "Paste the key: the app seals it to each machine.");
        const sameBefore = before.some((b) => now.sealedOn.some((s) => s.fingerprint === b.fingerprint));
        const allCurrent = held.every((h) => now.sealedOn.some((s) => s.fingerprint === h.fingerprint));
        if (!sameBefore || !allCurrent) {
          const beforeIds = new Set(before.map((s) => s.machineId));
          const machines = now.sealedOn.filter((s) => beforeIds.has(s.machineId)).map((s) => s.machineId);
          return { stale: { endpoint: now.endpoint, machines } };
        }
      }
      if (moved) return undefined;
      // A new key or endpoint was never tried.
      const api = { ...(endpoint !== undefined ? { endpoint } : {}), sealedOn: held, updatedAt: isoMs(out.clock.now()), updatedBy: refOf(by) };
      await accounts.putHubApi(tx, api);
      return { api, missing: await missingOn(tx, held), problems };
    });
    if (wrote.stale) {
      await reconcileEndpoint(out, accounts.claudeSecret({ kind: "hub" }), accounts.hubApi, accounts.putHubApi, wrote.stale.machines, wrote.stale.endpoint, () => void toMachines(out));
      throw new ToolError("invalid", "The workspace's API key changed while saving the endpoint.", "Save the endpoint again.");
    }
    const { api, missing, problems } = wrote;
    // Kept for the hosted runner, and brought to it if the app sealed it nothing (./claude_runner.ts). A lead Claude
    // refused for its sign-in carries on with this one, once the runner holds it too.
    void toMachines(out).finally(() => signedInAgain(out));
    return {
      hubApi: api,
      missingOn: missing,
      next: withProblems(`${STARTED_NEXT} Press Test to try it with one tiny claude call.`, problems),
    } as never;
  }),

  claude_hub_api_remove: outside(async (out) => {
    const before = await within(out, async (tx) => {
      await requireAdministrator(tx, out.caller);
      const before = await accounts.hubApi(tx, true);
      if (before) await accounts.removeHubApi(tx);
      return before;
    });
    if (before) {
      await accounts.forgetOn(
        out,
        { kind: "hub" },
        before.sealedOn.map((x) => x.machineId),
      );
      // A lead Claude refused on the key carries on with what it runs on now (the owner's subscription, a machine's
      // own login), as on a key saved; once, so one refused again waits for the next change.
      void signedInAgain(out);
    }
    return {
      ok: true,
      next:
        "Leads and work nobody started run on the workspace owner's subscription from their next start, else each " +
        "machine's own login; people who used the workspace's API key connect their own subscription.",
    } as never;
  }),

  claude_settings_set: async ({ tx, caller }, input) => {
    await requireAdministrator(tx, caller);
    if (typeof input.membersUseHubApi !== "boolean") throw new ToolError("invalid", "membersUseHubApi is true or false.");
    await accounts.setSettings(tx, { membersUseHubApi: input.membersUseHubApi });
    // A task waiting for leave to use the workspace's key goes on (src/tasks/signed_out.ts).
    await signinsChanged(tx);
    return { settings: await accounts.settings(tx), next: STARTED_NEXT } as never;
  },

  claude_subscription_set: outside(async (out, input) => {
    return (await connectSubscription(out, checkSeals(input.sealed ?? []), input)) as never;
  }),

  // Sign in with Claude (the hub's claude_signin): where the team has only computers of its own, on the one
  // `machineSignins` (src/plugs/own.ts) picks; else on fleetd's computers, as machine_claude_login makes it there, unless
  // the person asked for a computer of the team's, whose node signs in and keeps the token, which then spreads from it
  // (./claude_runner.ts). The machine it waits on is kept (`model_signin_on`, provider claude), as any instance may take
  // the code. A new sign-in replaces the subscription before it everywhere.
  claude_signin: outside(async (out, input) => {
    const code = typeof input.code === "string" ? input.code.trim() : undefined;
    if (code === "") throw new ToolError("invalid", "The code is empty: paste the one Claude's sign-in page shows.");
    const now = out.clock.now();
    const { p, pending, before } = await within(out, async (tx) => {
      const p = await me(tx, out.caller);
      let pending: slots.Pending | undefined;
      if (code === undefined) {
        const own = machineSignins();
        const setup = await accounts.setup(tx);
        const machine = await (own ? own.starts(tx, "claude", setup, p.personId, input) : signinMachine(tx, input.machineId));
        const slot = await slots.connect(tx, setup, p.personId, input, [machine]);
        pending = await slots.begin(tx, "claude", p.personId, machine, slot, now + SIGNIN_WAIT_MS);
      } else {
        pending = await slots.waiting(tx, "claude", p.personId, now);
        if (!pending) throw new ToolError("invalid", "No Claude sign-in is waiting for a code.", SIGN_IN_AGAIN);
      }
      return { p, pending, before: (await accounts.subscription(tx, pending.slot))?.sealedOn ?? [] };
    });
    const { machine: m, slot } = pending;
    const ended = () => within(out, tx => slots.completed(tx, "claude", p.personId, pending));
    if (m === RUNNER_ID) {
      let answer: Awaited<ReturnType<typeof hostedClaudeSignin>>;
      try {
        answer = await hostedClaudeSignin(out, slot, code);
      } catch (e) {
        // A start that failed waits for nothing, and a used or wrong code ends the hosted sign-in: the next code finds
        // none waiting.
        await ended();
        throw e;
      }
      if ("loginUrl" in answer) return { loginUrl: answer.loginUrl, next: SIGNIN_NEXT } as never;
      const saved = await connectSubscription(out, answer.seals, {}, pending);
      return { signedIn: true, me: saved.me, missingOn: saved.missingOn, next: STARTED_NEXT } as never;
    }
    await within(out, async (tx) => {
      await machineSignins()?.waits(tx, "claude", m);
      await accounts.claudeSecret(slots.ownAccount(p.personId, slot)).ready(tx, m);
      if (!(await signinReady(tx, m))) throw new ToolError("machine_offline", `${m} went offline before the sign-in ended.`, `${SIGN_IN_AGAIN.slice(0, -1)} while ${m} is online.`);
    });
    // A computer's sign-in waits on after a code Claude refused, for the right one, as the hub's does.
    const answer = await sessionCall(out, m, { op: "claude_signin", personId: slot, ...(code !== undefined ? { code } : {}) }).catch(async (e: unknown) => {
      if (code === undefined) await ended();
      throw e;
    });
    if (code === undefined) {
      if (typeof answer.loginUrl !== "string") throw new ToolError("failed", `${m} gave no page to sign in at.`, SIGN_IN_AGAIN);
      await within(out, (tx) => slots.pageCame(tx, "claude", p.personId, pending, out.clock.now() + SIGNIN_WAIT_MS));
      return { loginUrl: answer.loginUrl, next: SIGNIN_NEXT } as never;
    }
    const fingerprint = fingerprintOf(answer);
    if (fingerprint === undefined) throw new ToolError("failed", `${m} kept no subscription.`, SIGN_IN_AGAIN);
    const subscription: ClaudeSubscription = { sealedOn: [{ machineId: m, fingerprint }], connectedAt: isoMs(out.clock.now()), signedIn: true };
    const { saved, gone } = await within(out, async (tx) => {
      await eventsFirst(tx);
      await slots.completed(tx, "claude", p.personId, pending);
      const was = await accounts.subscription(tx, slot, true);
      const same = was?.sealedOn.some(seal => seal.fingerprint === fingerprint);
      if (same && was) subscription.connectedAt = was.connectedAt;
      await accounts.putSubscription(tx, slot, subscription);
      if (!same) await reconnected({ ...out, tx }, slot);
      await signinsChanged(tx);
      // A new bot's intro held for want of a working Claude starts now (src/projects/intro.ts).
      await resumeLater(tx);
      const prior = new Set([...before, ...(was?.sealedOn ?? [])].map((x) => x.machineId));
      return {
        saved: { me: (await accounts.setup(tx)).person(p), missingOn: await missingOn(tx, subscription.sealedOn) },
        gone: [...prior].filter((x) => x !== m),
      };
    });
    // The new token replaces the one before everywhere: the other machines forget theirs, then get this one from m.
    await accounts.forgetOn(out, slots.ownAccount(p.personId, slot), gone);
    void toMachines(out).finally(() => signedInAgain(out));
    return { signedIn: true, ...saved, next: STARTED_NEXT } as never;
  }),

  claude_subscription_remove: outside(async (out, input) => {
    // The row and its `people.changed` go together; the nodes drop the token after.
    const { account, before, mine } = await within(out, async (tx) => {
      await eventsFirst(tx);
      const p = await me(tx, out.caller);
      const account = slots.named(await accounts.setup(tx), p.personId, input.accountId);
      const slot = accounts.accountKey(account);
      await tx`delete from model_signin_on where provider = 'claude' and person_id = ${p.personId} and coalesce(account,person_id) = ${slot}`;
      const before = await accounts.subscription(tx, slot, true);
      if (before) {
        await accounts.removeSubscription(tx, slot);
        await announce(tx, out.clock.now(), { change: "account_removed", person: refOf(p), by: refOf(p) }, `${p.name} removed their Claude subscription`);
      }
      return { account, before, mine: (await accounts.setup(tx)).person(p) };
    });
    if (before) {
      await accounts.forgetOn(
        out,
        account,
        before.sealedOn.map((x) => x.machineId),
      );
      void signedInAgain(out);
    }
    return { me: mine, next: STARTED_NEXT } as never;
  }),

  // Runs on went with Settings › AI: an older app still sends it, and nothing is kept (the hub's).
  claude_choice_set: async ({ tx, caller }) => {
    const p = await me(tx, caller);
    return { me: (await accounts.setup(tx)).person(p), next: accounts.RUNS_ON_GONE } as never;
  },

  claude_account_test: outside(async (out, input) => {
    const { account, machineId } = await within(out, async (tx) => {
      let account: ClaudeAccount;
      let held: ClaudeSealedOn[];
      if (input.account === "hub_api") {
        await requireAdministrator(tx, out.caller);
        const api = await accounts.hubApi(tx);
        if (!api) throw new ToolError("not_found", "The workspace has no API key.", "Save one first with claude_hub_api_set.");
        [account, held] = [{ kind: "hub" }, api.sealedOn];
      } else if (input.account === "mine") {
        const p = await me(tx, out.caller);
        account = slots.named(await accounts.setup(tx), p.personId, input.accountId);
        const subscription = await accounts.subscription(tx, accounts.accountKey(account));
        if (!subscription) {
          throw new ToolError("not_found", "You have no subscription connected.", "Paste the token `claude setup-token` prints, then test it.");
        }
        held = subscription.sealedOn;
      } else {
        throw new ToolError("invalid", "account is hub_api or mine.");
      }
      return { account, machineId: await holding(tx, held, input.machineId) };
    });
    const [answer, override] = await Promise.all([sessionCall(out, machineId, { op: "claude_account_test", account }), overriding(out, machineId)]);
    if (account.kind === "hub") invalidateServed(out.service, out.team, "claude");
    // The machine's own claude settings replace the account there: a Test that worked tried them, not the account.
    const ok = answer.ok === true && override === undefined;
    const said = [typeof answer.error === "string" ? plainRefusal(answer.error) : undefined, override].filter((x) => x !== undefined).join(" ") || undefined;
    const tried: ClaudeTest = { at: isoMs(out.clock.now()), machineId, ok, ...(!ok && said !== undefined ? { error: said } : {}) };
    await within(out, async (tx) => {
      await tested(tx, accounts.accountKey(account), tried);
      // A new bot's intro held for want of a working Claude starts now (src/projects/intro.ts).
      if (ok) await resumeLater(tx);
    });
    // What it refused before goes on (./account_stop.ts).
    if (ok) void signedInAgain(out);
    return {
      test: tried,
      ...(!ok ? { next: account.kind === "hub" ? "Check the key and endpoint, then save them again." : "Run `claude setup-token` again and paste the new token." } : {}),
    } as never;
  }),
});
