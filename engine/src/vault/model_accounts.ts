// Which account an agent on another provider than Claude runs on (the hub's model_accounts, same rule as for Claude):
// each person's own sign-in per provider (`model_accounts`), the team's key (Google's: claude_accounts' `gemini` row,
// ./gemini_tools.ts; OpenAI's: its `openai` row, ./openai_tools.ts) and the members' switch (claude_settings', the same
// one as Claude's). Provider is "google", "openai" or "xai"; another plugs in as one more entry of PROVIDERS.
//
// The rules are the hub's own `Setup` with the provider's words, imported: an order's agents run on its starter's own
// sign-in, else on the team's key when they may use it, and go on on the key when the sign-in's plan hits its usage
// limit (../tasks/executor/sessions.ts `keyFallback`); a lead's, or work nobody started, on the team's
// key, else the first owner's sign-in. One person's sign-in never runs anyone else's work. A thread's account is
// recorded per provider (`google:hub`, `google:p_…`, ../tasks/executor/sessions.ts), so a usage limit pauses only that
// account. A sign-in on fleetd's computers is kept sealed for their agents there; its record here holds where, its plan
// and when, never the sign-in.
import type { ClaudeAccount, ClaudeChoice, ClaudeHubApi, KnownModelProvider, ModelProvider, ModelSubscription, Person, PersonId, PersonModel } from "fleetd/contracts";
import { GOOGLE_WORDS, OPENAI_WORDS, XAI_WORDS, launchAccount, modelAccountKey, type Refusal, type Whose } from "fleetd/hub/claude_accounts/setup";
import { offline } from "fleetd/hub/link/node_errors";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { CAP_ACCOUNT_SLOTS, CAP_MODEL_ACCOUNTS } from "fleetd/shared/node_link";
import { addJob, outsideJob, together, type Tx } from "../area.ts";
import { roomReader } from "./account_room.ts";
import { machineLink } from "../link/area.ts";
import { listPeople } from "../people/store.ts";
import { machineSignins } from "../plugs/own.ts";
import { forgetSecret, geminiKey, type NodeSecret, openaiKey, xaiKey, settings, setup as claudeSetup, Setup, type SharedSetup, whoseForLead, whoseForTask } from "./claude_accounts.ts";

/** Each provider: its team key, as the hub's Setup takes an API key's record, and its words. */
const PROVIDERS: Record<KnownModelProvider, { teamKey: (tx: Tx) => Promise<ClaudeHubApi | undefined>; words: typeof GOOGLE_WORDS }> = {
  // Read when called: the vault's accounts and this module import each other through the link area.
  google: { teamKey: (tx) => geminiKey(tx), words: GOOGLE_WORDS },
  openai: { teamKey: (tx) => openaiKey(tx), words: OPENAI_WORDS },
  xai: { teamKey: (tx) => xaiKey(tx), words: XAI_WORDS },
};

export const isProvider = (p: unknown): p is KnownModelProvider => typeof p === "string" && Object.hasOwn(PROVIDERS, p);

/** A row's sign-in as everyone reads it: a renewal under way on a machine (`machineSignins`, src/plugs/own.ts) is the
 * row's alone, and ends with whatever is put in its place. */
const shown = ({ renewal: _, ...sub }: ModelSubscription & { renewal?: unknown }): ModelSubscription => sub;

export async function subscription(tx: Tx, provider: ModelProvider, person: PersonId, lock = false): Promise<ModelSubscription | undefined> {
  const [row] = await tx<{ data: ModelSubscription }[]>`select data from model_accounts where provider = ${provider} and account = ${person} ${lock ? tx`for update` : tx``}`;
  return row && shown(row.data);
}

export async function putSubscription(tx: Tx, provider: ModelProvider, person: PersonId, s: ModelSubscription): Promise<void> {
  await tx`insert into model_accounts (provider, account, data) values (${provider}, ${person}, ${s}::jsonb)
    on conflict (team_id, provider, account) do update set data = excluded.data`;
}

export async function removeSubscription(tx: Tx, provider: ModelProvider, person: PersonId): Promise<void> {
  await tx`delete from model_accounts where provider = ${provider} and account = ${person}`;
}

export async function subscriptions(tx: Tx, provider: ModelProvider): Promise<Map<string, ModelSubscription>> {
  const rows = await tx<{ account: string; data: ModelSubscription }[]>`select account, data from model_accounts where provider = ${provider} order by slot_added nulls first, account collate "C"`;
  return new Map(rows.map((r) => [r.account, shown(r.data)]));
}

/** sealedOn's order: by machine. */
export const byMachine = (a: { machineId: string }, b: { machineId: string }) => (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0);

export async function setChoice(tx: Tx, provider: ModelProvider, person: PersonId, choice: ClaudeChoice | undefined): Promise<void> {
  if (choice === undefined) await tx`delete from model_choices where provider = ${provider} and person_id = ${person}`;
  else {
    await tx`insert into model_choices (provider, person_id, choice) values (${provider}, ${person}, ${choice})
      on conflict (team_id, provider, person_id) do update set choice = excluded.choice`;
  }
}

/** Everything the provider's `Setup.runsOn` reads, as it is now, plus the live people list. */
export async function setupWithPeople(tx: Tx, provider: ModelProvider, shared?: SharedSetup): Promise<{ setup: Setup; people: Person[] }> {
  const p = isProvider(provider) ? PROVIDERS[provider] : undefined;
  if (p === undefined) throw new Error(`no model provider ${provider}`);
  const [people, key, set, subs] = await together(
    shared?.people ? Promise.resolve(shared.people) : listPeople(tx, false),
    p.teamKey(tx),
    shared?.settings ? Promise.resolve(shared.settings) : settings(tx),
    subscriptions(tx, provider),
  );
  return {
    setup: new Setup(
      key,
      set,
      subs,
      people.find((x) => x.role === "owner")?.personId,
      new Map(people.map((x) => [x.personId, x.role])),
      p.words,
      new Map(people.map(person => [person.personId, person.name])),
      provider,
      subs.size ? await roomReader(tx) : undefined,
    ),
    people,
  };
}

/** Everything the provider's `Setup.runsOn` reads, as it is now. */
export async function setup(tx: Tx, provider: ModelProvider, shared?: SharedSetup): Promise<Setup> {
  return (await setupWithPeople(tx, provider, shared)).setup;
}

/**
 * Whether work on `person`'s own plan on `machine` goes on on the workspace's key when the plan hits its usage limit
 * (SessionLaunch.keyFallback; the hub's model_accounts `keyFallback`): the key for the provider (Claude's with none) is
 * theirs to use and held there.
 */
export async function keyFallback(tx: Tx, provider: ModelProvider | undefined, person: PersonId, machine: string): Promise<boolean> {
  return (provider === undefined ? await claudeSetup(tx) : await setup(tx, provider)).keyFallback(person, machine);
}

/** A person's setup for the provider, as the tools show it. */
export async function personModel(tx: Tx, provider: ModelProvider, person: Person): Promise<PersonModel> {
  return (await setup(tx, provider)).person(person) as PersonModel;
}

/** What `whose` work on `machine` runs on with the provider: undefined for the machine's own sign-in; a Refusal when it
 * can't run. */
async function account(tx: Tx, provider: ModelProvider, whose: (s: Setup) => Promise<Whose> | Whose, machine: string): Promise<ClaudeAccount | undefined | Refusal> {
  const s = await setup(tx, provider);
  const node = await modelNode(tx, machine);
  return launchAccount(s, await whose(s), machine, () => node);
}

/** Whether `machine` runs work on a provider's account beside Claude's: linked, and new enough to keep each person's
 * sign-in apart (CAP_MODEL_ACCOUNTS, as the hub asks). */
async function modelNode(tx: Tx, machine: string): Promise<"runs" | "too_old" | "offline"> {
  const link = await machineLink(tx, machine);
  if (!link?.linked) return "offline";
  return link.capabilities.includes(CAP_MODEL_ACCOUNTS) ? "runs" : "too_old";
}

/** A person's sign-in with the provider as a node keeps it (`model_signin_secret`), for forgetSecret. */
export const signinSecret = (provider: ModelProvider, personId: PersonId): NodeSecret => ({
  call: (set) => ({ op: "model_signin_secret", provider, personId, ...(set === undefined ? {} : { set: set as { sealed: string } }) }),
  ready: async (tx, m) => {
    const state = await modelNode(tx, m);
    if (state === "offline") throw offline(m);
    if (state === "too_old" || (personId.includes(".") && !(await machineLink(tx, m))?.capabilities.includes(CAP_ACCOUNT_SLOTS))) throw new ToolError("invalid", `${m}'s node is too old to keep a person's own ${provider} sign-in.`, `Update fleetd on ${m} and restart its node.`);
  },
});

/** The provider's account for a task of `order` on `machine` (the order's starter's, else the team's). */
export const forTask = (tx: Tx, provider: ModelProvider, order: string | undefined, machine: string) => account(tx, provider, (s) => whoseForTask(tx, s, order), machine);

/** The provider's account for a lead (the team's key, else the first owner's sign-in). */
export const forLead = (tx: Tx, provider: ModelProvider, machine: string, payer: Whose = { hub: true }) =>
  account(tx, provider, (setup) => "person" in payer ? whoseForLead(payer.person, setup) : payer, machine);

/** The key the provider's account for a task of `order` is recorded and paused by on `machine` (`google:hub`,
 * `google:p_…`), or undefined when it has none there. */
export async function taskAccountKey(tx: Tx, provider: ModelProvider, order: string | undefined, machine: string): Promise<string | undefined> {
  const s = await setup(tx, provider);
  const on = s.runsOn(await whoseForTask(tx, s, order), machine, undefined, "gate");
  return on.kind === "account" ? modelAccountKey(provider, on.account) : undefined;
}

/** The job that has the nodes forget a person's sign-in once the rows that named it are gone. */
export const FORGET_JOB = "vault.model_forget";
type ForgetData = { provider: ModelProvider; person: PersonId; machines: string[] };

/**
 * A removed person's sign-ins are forgotten everywhere (people's FORGETS, the hub's `forgetPerson`): the rows and their
 * choices go in the removal's transaction, so nobody's work runs on them again, and a job per provider has the team's
 * machines that held one drop it (fleetd's computers' copy is the row itself).
 */
export async function forgetPerson(tx: Tx, person: PersonId): Promise<void> {
  const waited = await tx<{ provider: ModelProvider; account: string; machine: string }[]>`delete from model_signin_on where person_id = ${person}
    returning provider, coalesce(account, person_id) as account, machine_id as machine`;
  await tx`delete from hosted_model_signins where split_part(person_id, '.', 1) = ${person}`;
  const held = await tx<{ provider: ModelProvider; account: string; data: ModelSubscription }[]>`delete from model_accounts where split_part(account, '.', 1) = ${person} returning provider, account, data`;
  await tx`delete from model_choices where person_id = ${person}`;
  for (const { provider, account, data } of held) {
    const machines = data.sealedOn.map((x) => x.machineId).filter((m) => m !== RUNNER_ID);
    if (machines.length > 0) await addJob(tx, FORGET_JOB, { provider, person: account, machines } satisfies ForgetData);
  }
  // One still waiting on a machine of the team's ends there too.
  for (const { provider, account, machine } of machineSignins() ? waited : []) {
    if (provider !== "claude") await addJob(tx, FORGET_JOB, { provider, person: account, machines: [machine] } satisfies ForgetData);
  }
}

/** `vault.model_forget`: it holds no transaction while a node answers; run again, it only asks the nodes again. */
export const forgetJob = outsideJob(async (run, job) => {
  const { provider, person, machines } = job.data as ForgetData;
  await forgetSecret(run, signinSecret(provider, person), machines, `${person}'s ${provider} sign-in`);
});
