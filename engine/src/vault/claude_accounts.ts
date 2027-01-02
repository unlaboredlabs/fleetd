// Which Claude account each agent runs on (the hub's claude_accounts/index.ts). The team's rows keep the hub's
// API configuration, each person's subscription and choice, and the team-wide switch, with each node's fingerprint
// and never a key or token (`claude_accounts`, `claude_choices`, `claude_settings`): the app seals a key to each
// machine's own box key and the service only relays the boxes (./claude_tools.ts).
//
// At each launch the caller works out whose work it is (`whoseForTask`, `whoseForLead`) and what that runs on (the
// hub's `Setup.runsOn`, imported), sends the account in the launch and records it per thread (`thread_accounts`).
// Every function reads in the caller's transaction, so one that fails fails the launch's transaction with it; the
// hub's "could not read its Claude accounts" refusal has no case here.
import type { ClaudeAccount, ClaudeChoice, ClaudeHubApi, GeminiKey, OpenaiKey, XaiKey, ClaudeSealedOn, ClaudeSettings, ClaudeSubscription, Person, PersonId, ProjectRef } from "fleetd/contracts";
import { CAP_ACCOUNT_SLOTS, CAP_TURN_ACCOUNT } from "fleetd/shared/node_link";
import { accountFromKey, accountKey, CAP_CLAUDE_ACCOUNTS, launchAccount, leadAccountMoved, type NodeAccounts, type Refusal, Setup, type Whose } from "fleetd/hub/claude_accounts/setup";
import { offline } from "fleetd/hub/link/node_errors";
import { ToolError } from "fleetd/shared/errors";
import type { SessionCall } from "fleetd/shared/sessions";
import { addJob, eventsFirst, outsideJob, type Service, together, type Tx } from "../area.ts";
import { roomReader } from "./account_room.ts";
import { machineLink } from "../link/area.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { listPeople } from "../people/store.ts";
import { sessionCall } from "./node.ts";
import { setThreadAccountKey } from "./thread_accounts.ts";

export { accountFromKey, accountKey, isRefusal, type Refusal, type Whose } from "fleetd/hub/claude_accounts/setup";

export { Setup };

export const TURN_PAYERS = "leads.turn_payers";
export const HUB = "hub";
/** The team's Gemini API key's row (./gemini_tools.ts): no person's, so no subscription. */
export const GEMINI = "gemini";
/** The team's OpenAI API key's row (./openai_tools.ts), the same way. */
export const OPENAI = "openai";
export const XAI = "xai";
const MEMBERS_USE_HUB_API = "members_use_hub_api";

async function get<T>(tx: Tx, account: string, lock = false): Promise<T | undefined> {
  const [row] = await tx<{ data: T }[]>`select data from claude_accounts where account = ${account} ${lock ? tx`for update` : tx``}`;
  return row?.data;
}

/** What a save read of a secret's row: the machines that hold it, and the row's version, which every write changes. */
export type Seen = { on: ClaudeSealedOn[]; version?: string };

export async function seen(tx: Tx, account: string, lock = false): Promise<Seen> {
  const [row] = await tx<{ on: ClaudeSealedOn[]; version: string }[]>`select data -> 'sealedOn' as on, xmin::text || ctid::text as version
    from claude_accounts where account = ${account} ${lock ? tx`for update` : tx``}`;
  return row ?? { on: [] };
}

async function put(tx: Tx, account: string, value: unknown): Promise<void> {
  await tx`insert into claude_accounts (account, data) values (${account}, ${value}::jsonb)
    on conflict (team_id, account) do update set data = excluded.data`;
}

async function remove(tx: Tx, account: string): Promise<void> {
  await tx`delete from claude_accounts where account = ${account}`;
  // The service's own copy for the hosted runner (./claude_runner.ts) goes with it.
  await tx`delete from claude_account_copies where account = ${account}`;
}

export const hubApi = (tx: Tx, lock = false) => get<ClaudeHubApi>(tx, HUB, lock);
export const putHubApi = (tx: Tx, api: ClaudeHubApi) => put(tx, HUB, api);
export const removeHubApi = (tx: Tx) => remove(tx, HUB);
export const geminiKey = (tx: Tx, lock = false) => get<GeminiKey>(tx, GEMINI, lock);
export const putGeminiKey = (tx: Tx, key: GeminiKey) => put(tx, GEMINI, key);
export const removeGeminiKey = (tx: Tx) => remove(tx, GEMINI);
export const openaiKey = (tx: Tx, lock = false) => get<OpenaiKey>(tx, OPENAI, lock);
export const putOpenaiKey = (tx: Tx, key: OpenaiKey) => put(tx, OPENAI, key);
export const removeOpenaiKey = (tx: Tx) => remove(tx, OPENAI);
export const xaiKey = (tx: Tx, lock = false) => get<XaiKey>(tx, XAI, lock);
export const putXaiKey = (tx: Tx, key: XaiKey) => put(tx, XAI, key);
export const removeXaiKey = (tx: Tx) => remove(tx, XAI);
export const subscription = (tx: Tx, person: PersonId, lock = false) => get<ClaudeSubscription>(tx, person, lock);
export const putSubscription = (tx: Tx, person: PersonId, s: ClaudeSubscription) => put(tx, person, s);
export const removeSubscription = (tx: Tx, person: PersonId) => remove(tx, person);

/** Every connected subscription, by person. */
export async function subscriptions(tx: Tx): Promise<Map<string, ClaudeSubscription>> {
  const rows = await tx<{ account: string; data: ClaudeSubscription }[]>`
    select account, data from claude_accounts where account not in (${HUB}, ${GEMINI}, ${OPENAI}, ${XAI}) order by slot_added nulls first, account collate "C"`;
  return new Map(rows.map((r) => [r.account, r.data]));
}

/** What an older app hears when it sets Runs on (claude_choice_set, model_choice_set), gone with Settings › AI: a copy
 * of the hub's `RUNS_ON_GONE` (fleetd/hub/claude_accounts/people.ts, which its package doesn't export). */
export const RUNS_ON_GONE =
  "Runs on is gone: each person's agents run on their own plan first, then the workspace's key when the plan hits its limit (if members may use it). Nothing was changed; see Settings › AI & models.";

export async function setChoice(tx: Tx, person: PersonId, choice: ClaudeChoice | undefined): Promise<void> {
  if (choice === undefined) await tx`delete from claude_choices where person_id = ${person}`;
  else {
    await tx`insert into claude_choices (person_id, choice) values (${person}, ${choice})
      on conflict (team_id, person_id) do update set choice = excluded.choice`;
  }
}

/** The team-wide switches; no row is the default. */
export async function settings(tx: Tx): Promise<ClaudeSettings> {
  const [row] = await tx<{ value: string }[]>`select value from claude_settings where key = ${MEMBERS_USE_HUB_API}`;
  return { membersUseHubApi: row === undefined || Number(row.value) !== 0 };
}

export async function setSettings(tx: Tx, s: ClaudeSettings): Promise<void> {
  await tx`insert into claude_settings (key, value) values (${MEMBERS_USE_HUB_API}, ${s.membersUseHubApi ? 1 : 0})
    on conflict (team_id, key) do update set value = excluded.value`;
}

/** The account a session was launched on; none for the machine's own login, or on an added endpoint (`@…:local`). */
export async function threadAccount(tx: Tx, machineId: string, threadId: string): Promise<ClaudeAccount | undefined> {
  const [row] = await tx<{ account: string }[]>`select account from thread_accounts where machine_id = ${machineId} and thread_id = ${threadId}`;
  return row && !row.account.startsWith("@") ? accountFromKey(row.account) : undefined;
}

/**
 * Whether a lead's thread would launch now on another Claude account than it did (the hub's `leadMoved`). One on
 * another provider's account (`google:hub`, `openai:…`) keeps its thread: Claude's changes don't move it.
 */
export async function leadMoved(tx: Tx, machineId: string, threadId: string): Promise<boolean> {
  const [row] = await tx<{ account: string }[]>`select account from thread_accounts where machine_id = ${machineId} and thread_id = ${threadId}`;
  if (row?.account.includes(":") || (await machineLink(tx, machineId))?.capabilities.includes(CAP_TURN_ACCOUNT)) return false;
  return leadAccountMoved(await setup(tx), machineId, row ? accountFromKey(row.account) : undefined);
}

export const setThreadAccount = (tx: Tx, machineId: string, threadId: string, account: ClaudeAccount): Promise<void> => setThreadAccountKey(tx, machineId, threadId, accountKey(account));

export { setThreadAccountKey };

export type SharedSetup = { people?: Person[]; settings?: ClaudeSettings };

/** Everything `Setup.runsOn` reads, as it is now, plus the live people list and subscriptions (so callers don't re-query them). */
export async function setupWithPeople(tx: Tx, shared?: SharedSetup): Promise<{ setup: Setup; people: Person[]; subscriptions: Map<string, ClaudeSubscription> }> {
  // Four reads, sent together, as every agent's and lead's start waits for them.
  const [people, api, set, subs] = await together(
    shared?.people ? Promise.resolve(shared.people) : listPeople(tx, false),
    hubApi(tx),
    shared?.settings ? Promise.resolve(shared.settings) : settings(tx),
    subscriptions(tx),
  );
  return {
    setup: new Setup(
      api,
      set,
      subs,
      people.find((p) => p.role === "owner")?.personId,
      new Map(people.map((p) => [p.personId, p.role])),
      undefined,
      new Map(people.map(person => [person.personId, person.name])),
      "claude",
      subs.size ? await roomReader(tx) : undefined,
    ),
    people,
    subscriptions: subs,
  };
}

/** Everything `Setup.runsOn` reads, as it is now. */
export async function setup(tx: Tx, shared?: SharedSetup): Promise<Setup> {
  return (await setupWithPeople(tx, shared)).setup;
}

export async function whoseForTask(tx: Tx, s: Setup, order?: string): Promise<Whose> {
  const started = order !== undefined ? (await workstreamGet(tx, order))?.startedBy?.personId : undefined;
  if (!started) return { hub: true };
  return s.roles.has(started) ? { person: started } : { removed: true };
}

export function whoseForLead(person?: string, setup?: Setup): Whose {
  if (!person) return { hub: true };
  return setup && !setup.roles.has(person) ? { removed: true } : { person };
}

/** What the machine's node said of Claude accounts in its hello. */
export async function nodeAccounts(tx: Tx, machineId: string): Promise<NodeAccounts> {
  const link = await machineLink(tx, machineId);
  if (!link?.linked) return "offline";
  return link.capabilities.includes(CAP_CLAUDE_ACCOUNTS) ? "runs" : "too_old";
}

/** `launchAccount` for a task of `order` in project `r` on `machine`. */
export async function forTask(tx: Tx, r: ProjectRef, order: string | undefined, machine: string): Promise<ClaudeAccount | undefined | Refusal> {
  const s = await setup(tx);
  const node = await nodeAccounts(tx, machine);
  return launchAccount(s, await whoseForTask(tx, s, order), machine, () => node);
}

/** `launchAccount` for the lead of project `r` on `machine`: its own, or fleetd's computers' for a lead moved there. */
export async function forLead(tx: Tx, r: ProjectRef, machine = r.machineId, person?: string): Promise<ClaudeAccount | undefined | Refusal> {
  const s = await setup(tx);
  const node = await nodeAccounts(tx, machine);
  return launchAccount(s, whoseForLead(person, s), machine, () => node);
}

/** The key of the account a task would run on, on `machine`: whose usage pause holds it. */
export async function taskAccountKey(tx: Tx, r: ProjectRef, order: string | undefined, machine: string): Promise<string | undefined> {
  const s = await setup(tx);
  const on = s.runsOn(await whoseForTask(tx, s, order), machine, undefined, "gate");
  return on.kind === "account" ? accountKey(on.account) : undefined;
}

/** The key of the account the lead of project `r` runs on (on `machine`, defaulting to `r.machineId`). */
export async function leadAccountKey(tx: Tx, r: ProjectRef, machine = r.machineId): Promise<string | undefined> {
  const s = await setup(tx);
  const on = s.runsOn(whoseForLead(), machine);
  return on.kind === "account" ? accountKey(on.account) : undefined;
}

/**
 * Each online node of `machines` forgets the account's secret, asked with no transaction open. One offline keeps
 * it unused, as on the hub.
 */
export const forgetOn = (at: { service: Service; team: string }, account: ClaudeAccount, machines: string[]): Promise<void> =>
  forgetSecret(at, claudeSecret(account), machines, `Claude account ${accountKey(account)}`);

/** One secret the nodes keep (the hub's claude_accounts/tools.ts `NodeSecret`): the session call that keeps it (`set`)
 * or forgets it (none), and whether a node can, which throws why it can't. */
export type NodeSecret = { call: (set?: Record<string, unknown>) => SessionCall; ready: (tx: Tx, m: string) => Promise<void> };

export const claudeSecret = (account: ClaudeAccount): NodeSecret => ({
  call: (set) => ({ op: "claude_account_secret", account, ...(set === undefined ? {} : { set }) }),
  ready: async (tx, m) => {
    const state = await nodeAccounts(tx, m);
    if (state === "offline") throw offline(m);
    if (state === "too_old" || (account.kind === "person" && account.accountId && !(await machineLink(tx, m))?.capabilities.includes(CAP_ACCOUNT_SLOTS))) {
      throw new ToolError("invalid", `${m}'s node is too old to run work on a Claude account.`, `Update fleetd on ${m} and restart its node.`);
    }
  },
});

/** forgetOn for any secret the nodes keep: each node of `machines` that can forgets it; one that can't keeps it unused. */
export async function forgetSecret(at: { service: Service; team: string }, secret: NodeSecret, machines: string[], what: string): Promise<void> {
  for (const m of machines) {
    try {
      await at.service.db.transaction(at.team, (tx) => secret.ready(tx, m));
    } catch (e) {
      // Offline or too old: it keeps the secret unused. Anything else is the caller's to see.
      if (!(e instanceof ToolError)) throw e;
      continue;
    }
    try {
      await sessionCall(at, m, secret.call());
    } catch (e) {
      console.warn(`${what} not forgotten on ${m}:`, (e as Error).message);
    }
  }
}

/** The job that has the nodes forget an account's secret once the rows that named it are gone. */
export const FORGET_JOB = "vault.claude_forget";
type ForgetData = { account: ClaudeAccount; machines: string[] };

/**
 * A removed person's subscription is forgotten everywhere (people's FORGETS, the hub's `forgetPerson`): the rows
 * go in the removal's transaction, so nobody's work runs on it again, and the job has the nodes drop the token.
 */
export async function forgetPerson(tx: Tx, personId: PersonId): Promise<void> {
  // Take the events counter before locking vault account rows (claude_accounts, model_accounts, onepassword_tokens),
  // matching account_stop and sign-in writers, while keeping earlier FORGETS entries that lock their own rows before
  // appending (github, personal, and google's mcp_servers delete) ahead of the counter.
  await eventsFirst(tx);
  const setupNow = await setup(tx);
  for (const account of setupNow.accountsOf(personId)) {
    const key = accountKey(account);
    const held = await subscription(tx, key, true);
    if (!held) continue;
    const machines = held.sealedOn.map(seal => seal.machineId);
    await removeSubscription(tx, key);
    await addJob(tx, FORGET_JOB, { account, machines } satisfies ForgetData);
  }
  await setChoice(tx, personId, undefined);
}

/** `vault.claude_forget`: it holds no transaction while a node answers; run again, it only asks the nodes again. */
export const forgetJob = outsideJob(async (run, job) => {
  const { account, machines } = job.data as ForgetData;
  await forgetOn(run, account, machines);
});
