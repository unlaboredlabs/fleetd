// Each person's own account on a model provider beside Claude, by provider (`google` for Antigravity), as Claude's
// claude_accounts_get, claude_choice_set and the subscription's connect and remove: model_accounts_get for everyone,
// model_choice_set, model_signin and model_signin_remove for a person's own. The workspace's key for the provider and
// the switch that lets members use it stay where they are (gemini_key_set, claude_settings_set).
//
// model_signin signs the person in on one agent machine (its node keeps the sign-in in a folder of the person's own,
// node/actions/model_signin.ts): without code it starts and answers the page to sign in at, with code it finishes on
// the machine where it started. The sign-in never comes to the hub; the hub records which machines hold it and its
// fingerprint, then spreads it to the others as a Claude subscription (../claude_accounts/spread.ts).
import type { ModelSubscription, Person, PersonModel } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_ACCOUNT_SLOTS, CAP_MODEL_ACCOUNTS } from "../../shared/node_link.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { accountRemoved, me as person, refOf, RUNS_ON_GONE } from "../claude_accounts/people.ts";
import { accountKey, accountOf, newAccountId, type Setup } from "../claude_accounts/setup.ts";
import { spread } from "../claude_accounts/spread.ts";
import { linked, nodeCan, sessionCall } from "../link/node_port.ts";
import { signedInAgain } from "../leads/signed_in.ts";
import { grokSigninChanged } from "../projects/served.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import type { Usage } from "../usage/service.ts";
import { ModelAccountStore } from "./index.ts";
import { type Provider, providerFor } from "./providers.ts";

const STARTED_NEXT = "Agents started from now on run this way; a running agent keeps the account it started on.";

/** Where each person's sign-in waits for its code: the machine it started on, by `provider/person`. */
const waiting = (hub: Hub) => hub.area("model_signin_waiting", () => new Map<string, { machine: string; account: string; attemptId?: string }>());

export function register(tools: Registry): void {
  tools.add("model_accounts_get", (hub, caller, input) => {
    requireRole(caller, "read");
    const s = store_(hub, input.provider);
    const setup = s.setup();
    let mine: Person | undefined;
    try {
      mine = me(hub, caller, s.provider);
    } catch {
      mine = undefined;
    }
    return {
      provider: s.provider.name,
      ...(setup.hubApi ? { hubApi: setup.hubApi } : {}),
      leadsRunOn: setup.runsOn({ hub: true }),
      settings: setup.settings,
      ...(mine ? { me: personModel(setup, mine) } : {}),
    };
  });

  // Runs on went with Settings › AI: an older app still sends it, and nothing is kept.
  tools.add("model_choice_set", (hub, caller, input) => {
    const s = store_(hub, input.provider);
    const p = me(hub, caller, s.provider);
    return { me: personModel(s.setup(), p), next: RUNS_ON_GONE };
  });

  tools.add("model_signin", async (hub, caller, input) => {
    const s = store_(hub, input.provider);
    const p = me(hub, caller, s.provider);
    const code = input.code?.trim();
    if (code === "") throw new ToolError("invalid", "The code is empty: paste the one the sign-in page shows.");
    const key = `${s.provider.name}/${p.personId}`;
    const current = waiting(hub).get(key);
    const grok = s.provider.name === "xai";
    if (grok) {
      if (!input.attemptId) throw new ToolError("invalid", "Start Grok sign-in with an attempt ID and use it to finish or cancel.");
      if (code !== undefined && code !== "finish" && code !== "cancel") throw new ToolError("invalid", "Grok sign-in doesn't use a code.");
      if (code === "finish" && input.attemptId !== current?.attemptId) throw new ToolError("invalid", "That Grok sign-in was cancelled or replaced.");
      if (code === "cancel" && current?.attemptId === input.attemptId) {
        waiting(hub).delete(key);
        if (ready(hub, current.machine)) await sessionCall(hub, current.machine, { op: "model_signin", provider: "xai", personId: current.account, code: "cancel" });
      }
      if (code === "cancel") return { next: "Sign-in cancelled." };
    }
    const target = code !== undefined ? current?.account : input.add ? newAccountId(p.personId) : firstKey(s, p.personId);
    if (!target) throw new ToolError("invalid", "No sign-in is waiting for a code.", `Press ${s.provider.signIn} again.`);
    const m = code !== undefined ? current?.machine : input.machineId !== undefined ? machineAsked(hub, s, input.machineId) : machineFor(hub, s, target);
    if (m === undefined) throw new ToolError("invalid", "No sign-in is waiting for a code.", `Press ${s.provider.signIn} again.`);
    const account = code === undefined && target === p.personId && !s.subscription(target) && nodeCan(hub, m, CAP_ACCOUNT_SLOTS)
      ? newAccountId(p.personId) : target;
    if (account !== p.personId && !nodeCan(hub, m, CAP_ACCOUNT_SLOTS)) throw new ToolError("invalid", `Update fleetd on ${m} to connect another account.`);
    if (!ready(hub, m) || !nodeCan(hub, m, s.provider.spreadsWith)) {
      throw new ToolError("machine_offline", `${m} went offline before the sign-in ended.`, `Press ${s.provider.signIn} again while ${m} is online.`);
    }
    // A replacement login or logout while this node call is in flight must win, even on
    // the same machine. Compare attempts, not just machine ids.
    const attempt = current && code !== undefined ? current : { machine: m, account, ...(grok ? { attemptId: input.attemptId } : {}) };
    waiting(hub).set(key, attempt);
    if (grok && current && code === undefined && ready(hub, current.machine)) {
      await sessionCall(hub, current.machine, { op: "model_signin", provider: "xai", personId: current.account, code: "cancel" });
      if (waiting(hub).get(key) !== attempt) throw new ToolError("invalid", "That sign-in was cancelled.");
    }
    const out = await sessionCall(hub, m, { op: "model_signin", provider: s.provider.name, personId: account, ...(code !== undefined ? { code } : {}) });
    if (waiting(hub).get(key) !== attempt) throw new ToolError("invalid", "That sign-in was cancelled.");
    const loginUrl = typeof out.loginUrl === "string" ? out.loginUrl : undefined;
    const signedIn = typeof out.signedIn === "string" ? out.signedIn : undefined;
    const fingerprint = typeof out.fingerprint === "string" ? out.fingerprint : undefined;
    if (loginUrl !== undefined && (code === undefined || grok)) {
      return {
        loginUrl,
        next: `Open loginUrl and sign in; then call model_signin again with ${s.provider.code}. The sign-in waits 10 minutes.`,
      };
    }
    waiting(hub).delete(key);
    if (signedIn === undefined || fingerprint === undefined) {
      throw new ToolError("failed", `${m} kept no sign-in.`, `Press ${s.provider.signIn} again: each sign-in page's code works once.`);
    }
    const before = s.subscription(account);
    // A new sign-in replaces the one before everywhere: the others forget theirs, then get this one.
    const others = (before?.sealedOn ?? []).filter((x) => x.machineId !== m && x.fingerprint !== fingerprint).map((x) => x.machineId);
    const same = before?.sealedOn.some((seal) => seal.fingerprint === fingerprint);
    const subscription: ModelSubscription = {
      connectedAt: same && before ? before.connectedAt : isoMs(hub.clock.now()),
      plan: signedIn,
      sealedOn: [
        ...(before?.sealedOn ?? []).filter((x) => x.machineId !== m && x.fingerprint === fingerprint),
        { machineId: m, fingerprint },
      ].sort((a, b) => (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0)),
    };
    s.putSubscription(account, subscription);
    if (grok) grokSigninChanged(hub, account);
    if (!same && (before || account === p.personId)) await hub.peek<Usage>("usage")?.reconnected(`${s.provider.name}:${account}`);
    // A lead refused for the account it ran on carries on with this one.
    signedInAgain(hub);
    await forgetOn(hub, s.provider, account, others);
    void spread(hub);
    return { signedIn, me: personModel(s.setup(), p), next: STARTED_NEXT };
  });

  tools.add("model_signin_remove", async (hub, caller, input) => {
    const s = store_(hub, input.provider);
    const p = me(hub, caller, s.provider);
    const account = input.accountId ?? firstKey(s, p.personId);
    if (account !== p.personId && !accountOf(p.personId, account)) throw new ToolError("invalid", "That isn't one of your accounts.");
    const before = s.subscription(account);
    await disconnect(hub, s, p.personId, account);
    if (s.provider.name === "xai") grokSigninChanged(hub, account);
    if (before) {
      accountRemoved(hub, refOf(p), `${s.provider.title} sign-in`);
      signedInAgain(hub);
    }
    return { me: personModel(s.setup(), p), next: STARTED_NEXT };
  });
}

/** A person's setup on the provider, as the tools show it. */
export function personModel(setup: Setup, p: Person): PersonModel {
  return setup.person(p);
}

function store_(hub: Hub, name: unknown): ModelAccountStore {
  const provider = providerFor(name);
  if (provider === undefined) throw new ToolError("invalid", `This workspace knows no provider ${String(name)}.`, "Update the workspace's fleetd.");
  return new ModelAccountStore(hub.db, provider);
}

const me = (hub: Hub, caller: Caller, provider: Provider) =>
  person(
    hub,
    caller,
    new ToolError("forbidden", `Only a person connects their own ${provider.title}, from one of their own devices.`, `Open ${provider.words.place}.`),
  );

const ready = (hub: Hub, m: string) => linked(hub, m) && nodeCan(hub, m, CAP_MODEL_ACCOUNTS);

function firstKey(store: ModelAccountStore, person: string): string {
  const first = store.setup().accountsOf(person)[0];
  return first ? accountKey(first) : person;
}

/** The machine a sign-in starts on: one already holding the person's, else the first agent machine online that can. */
function machineFor(hub: Hub, s: ModelAccountStore, personId: string): string {
  const held = s.subscription(personId)?.sealedOn.map((x) => x.machineId) ?? [];
  const machines = store(hub).machinesList().filter((x) => x.agentsMac !== true);
  const ids = [...held, ...machines.map((x) => x.machineId)];
  // One that can bring it to the others first (a ChatGPT sign-in goes only to nodes that leave its renewal to the workspace).
  const found = ids.find((m) => ready(hub, m) && nodeCan(hub, m, s.provider.spreadsWith) && (!personId.includes(".") || nodeCan(hub, m, CAP_ACCOUNT_SLOTS)));
  if (found !== undefined) return found;
  const online = machines.find((x) => linked(hub, x.machineId));
  if (online) {
    throw new ToolError("invalid", `${online.machineId}'s node is too old to keep your ${s.provider.title} sign-in.`, `Update fleetd on ${online.machineId} and restart its node.`);
  }
  throw new ToolError("machine_offline", "No machine that runs agents is online to sign in on.", "Start a node, then sign in again.");
}

/** The machine the person asked to sign in on: an agent machine of the workspace, online and able to. */
function machineAsked(hub: Hub, s: ModelAccountStore, m: unknown): string {
  const machine = typeof m === "string" ? store(hub).machinesList().find((x) => x.machineId === m && x.agentsMac !== true) : undefined;
  if (machine === undefined) throw new ToolError("invalid", `${String(m)} isn't a machine agents run on in this workspace.`);
  if (!linked(hub, machine.machineId)) throw new ToolError("machine_offline", `${machine.machineId} is offline.`, `Sign in with ${s.provider.title} there once it is online.`);
  if (!ready(hub, machine.machineId) || !nodeCan(hub, machine.machineId, s.provider.spreadsWith)) {
    throw new ToolError("invalid", `${machine.machineId}'s node is too old to keep your ${s.provider.title} sign-in.`, `Update fleetd on ${machine.machineId} and restart its node.`);
  }
  return machine.machineId;
}

/** Each online machine of `machines` forgets the person's sign-in; one offline keeps it unused. */
async function forgetOn(hub: Hub, provider: Provider, personId: string, machines: string[]): Promise<void> {
  await Promise.all(
    machines.map(async (m) => {
      if (!ready(hub, m)) return;
      try {
        await sessionCall(hub, m, { op: "model_signin_secret", provider: provider.name, personId });
      } catch (e) {
        console.warn(`a ${provider.title} sign-in not forgotten on ${m}:`, (e as Error).message);
      }
    }),
  );
}

/** Cancel the waiting sign-in too: it may be on a machine that never held the old one. */
async function disconnect(hub: Hub, s: ModelAccountStore, personId: string, account: string): Promise<void> {
  const key = `${s.provider.name}/${personId}`;
  const machines = new Set(s.subscription(account)?.sealedOn.map((x) => x.machineId));
  const attempt = waiting(hub).get(key);
  if (attempt?.account === account) {
    machines.add(attempt.machine);
    waiting(hub).delete(key);
  }
  s.removeSubscription(account);
  await forgetOn(hub, s.provider, account, [...machines]);
}

/** Forgets a removed person's sign-ins and picks on every provider (`person_remove`): nobody's work runs on them again. */
export async function forgetPerson(hub: Hub, personId: string, providers: readonly Provider[]): Promise<void> {
  await Promise.all(
    providers.map(async (provider) => {
      const accounts = new ModelAccountStore(hub.db, provider);
      const keys = new Set(accounts.setup().accountsOf(personId).map(accountKey));
      const attempt = waiting(hub).get(`${provider.name}/${personId}`);
      if (attempt) keys.add(attempt.account);
      await Promise.all([...keys].map((key) => disconnect(hub, accounts, personId, key)));
    }),
  );
}
