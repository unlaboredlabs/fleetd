// An account a model's provider refuses for a reason only a person can end: no credit, a key revoked, a sign-in gone.
// That one fact is kept on the account's own row (`stop`, beside the `lastTest` Settings shows), and everything that
// says a bot stopped is told from it: the chat's notice and "needs you" (src/leads/follow.ts), an agent waiting in the
// queue (src/tasks/follow.ts), the key's row in Settings.
//
// It ends when the account answers again: a turn begun since completes, a Test passes, or a new key or sign-in is saved,
// which writes the row anew. For the workspace's own keys fleetd looks by itself (./account_look.ts). A rate limit, a
// plan's usage window and a provider that doesn't answer are none of this: they keep their own waits.
//
// A module with no imports of the leads or the tasks, which both read it.
import type { ClaudeTest, HubEvent, ProjectRef, Task } from "fleetd/contracts";
import { KEY_NO_CREDIT as FLEETD_KEY_NO_CREDIT, plainRefusal as fleetdPlainRefusal } from "fleetd/hub/claude_accounts/refusal";
import { death } from "fleetd/hub/leads/cut_off";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import { oneLine } from "fleetd/hub/tasks/render";
import { capacityLost, creditsGone, isCreditsGoneMessage, stopIn } from "fleetd/hub/usage/classify";
import type { Clock } from "fleetd/shared/clock";
import { connectionModel, isConnectionModel } from "fleetd/shared/connections";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, eventsFirst, type Tx } from "../area.ts";
import { providerOfModel } from "../tasks/model_provider.ts";
import { outage } from "../projects/outage.ts";
import { endpointKey, servedBy } from "../projects/connections.ts";

/** What a Claude key's Test says of one whose account has no credit left. */
export const KEY_NO_CREDIT =
  "This key is out of credit: Anthropic said “Credit balance is too low”. Buy credits or turn on auto-reload in the Anthropic Console (Billing). Bots go on by themselves after that, or Test starts them at once.";

/** The package's `plainRefusal`, with the no-credit wording above in place of an older package's. */
export const plainRefusal = (said: string, kind: "hub" | "person" = "hub"): string => {
  const plain = fleetdPlainRefusal(said, kind);
  return plain === FLEETD_KEY_NO_CREDIT ? KEY_NO_CREDIT : plain;
};

/** What the apps say of a stop, the same in fleetd's own hub: `line` is one short sentence with no full stop.
 * `provider`: claude, openai, google, xai, or an added endpoint's id. */
export type Stop = { why: "credit" | "key" | "signed_out"; provider: string; line: string };

/** The stop on its account's row. `at`: since when; `looks`: how often fleetd has looked since; `passed`: when a look or
 * a Test last found it answering, with no turn completed on it yet; `passes`: how often that was so. */
export type RowStop = Stop & { at: string; looks: number; passed?: string; passes?: number };

type Account = { provider: string; row?: string; person?: string; key: boolean };

/** Where the account `key` (thread_accounts') is kept. No row: a machine's own login, or an added endpoint. */
export function accountOf(key: string | undefined): Account | undefined {
  if (!key || key.startsWith("@")) return undefined;
  const [provider, row] = key.includes(":") ? (key.split(":") as [string, string]) : ["claude", key];
  if (row === "local") return undefined;
  return row === "hub" ? { provider, row, key: true } : { provider, row, person: row.split(".")[0], key: false };
}

/** The `claude_accounts` row of each provider's workspace key. */
const KEY_ROWS: Record<string, string> = { claude: "hub", openai: "openai", google: "gemini", xai: "xai" };

/** The account's row, for a statement: a person's sign-in with another provider than Claude is in `model_accounts`. */
const rowOf = (tx: Tx, on: Account) =>
  on.key || on.provider === "claude"
    ? tx`claude_accounts where account = ${on.key ? (KEY_ROWS[on.provider] ?? "") : on.row!}`
    : tx`model_accounts where provider = ${on.provider} and account = ${on.row!}`;

/** The machines each account's row says hold it, read once for every account: asked by the account's key. */
export async function holders(tx: Tx): Promise<(key: string) => readonly string[]> {
  const held = (table: string) => tx`array(select x ->> 'machineId' from jsonb_array_elements(case when jsonb_typeof(data -> 'sealedOn') = 'array' then data -> 'sealedOn' else '[]'::jsonb end) x) as machines from ${tx(table)}`;
  const rows = await tx<{ provider: string; account: string; machines: string[] }[]>`
    select '' as provider, account, ${held("claude_accounts")} union all select provider, account, ${held("model_accounts")}`;
  const by = new Map(rows.map((row) => [`${row.provider}:${row.account}`, row.machines]));
  return (key) => {
    const on = accountOf(key);
    if (!on) return [];
    return by.get(on.key || on.provider === "claude" ? `:${on.key ? (KEY_ROWS[on.provider] ?? "") : on.row!}` : `${on.provider}:${on.row!}`) ?? [];
  };
}

type Data = { stop?: RowStop; lastTest?: ClaudeTest; updatedAt?: string; connectedAt?: string };

async function read(tx: Tx, on: Account, lock = false): Promise<Data | undefined> {
  const [row] = await tx<{ data: Data }[]>`select data from ${rowOf(tx, on)} ${lock ? tx`for update` : tx``}`;
  return row?.data;
}

async function merge(tx: Tx, on: Account, data: Data, drop = false): Promise<void> {
  const [table, where] = on.key || on.provider === "claude"
    ? [tx`claude_accounts`, tx`account = ${on.key ? (KEY_ROWS[on.provider] ?? "") : on.row!}`]
    : [tx`model_accounts`, tx`provider = ${on.provider} and account = ${on.row!}`];
  await tx`update ${table} set data = ${drop ? tx`data - 'stop'` : tx`data`} || ${data}::jsonb where ${where}`;
}

const NAMES: Record<string, { key: string; signin: string; console: string }> = {
  claude: { key: "Claude", signin: "Claude", console: "the Anthropic Console" },
  openai: { key: "OpenAI", signin: "ChatGPT", console: "OpenAI's billing page" },
  google: { key: "Gemini", signin: "Google", console: "Google AI Studio" },
  xai: { key: "xAI", signin: "Grok", console: "the xAI console" },
};

/**
 * The stop a turn's end says, on the account `key` it ran on; undefined for any other end. `provider`: the model's, for a
 * machine's own login or an endpoint, which `name` names. Gemini's "exceeded your current quota" and a plan's own
 * credits are limits that come back by themselves, so neither is one.
 */
export function accountStop(event: HubEvent, key: string | undefined, provider: string, name?: string): Stop | undefined {
  const on = accountOf(key);
  const of = on?.provider ?? provider;
  const names = NAMES[of];
  if (creditsGone(event)) {
    if (of === "google" || on?.person !== undefined) return undefined;
    return { why: "credit", provider: of, line: names === undefined ? `${name ?? of} is out of credit` : `${names.key} key is out of credit` };
  }
  if ((event.type !== "thread.failed" && event.type !== "thread.usage_limited") || death(event.type, event.data as Record<string, unknown> | undefined, event.machineId ?? "").kind !== "signed_out") return undefined;
  if (names === undefined) return { why: "key", provider: of, line: `${name ?? of} key was refused` };
  if (on?.key) return { why: "key", provider: of, line: `${names.key} key was refused` };
  // Fleetd's own computers have no login of their own: only a key or a person's sign-in brings one.
  if (!on && event.machineId === RUNNER_ID) return { why: "key", provider: of, line: `This bot has no ${names.key} key to run on` };
  return { why: "signed_out", provider: of, line: `${names.signin} sign-in ended` };
}

/** The stop a direct Messages API refusal on the workspace's Claude key says, or undefined for any other status (a
 * capacity limit, overloaded, a 5xx or a bad request isn't an account stop). */
export function directStop(status: number, text: string): Stop | undefined {
  if (status === 408 || status === 429 || status >= 500) return undefined;
  if (status === 402 || isCreditsGoneMessage(text)) return { why: "credit", provider: "claude", line: `${NAMES.claude!.key} key is out of credit` };
  if (status === 401 || status === 403) return { why: "key", provider: "claude", line: `${NAMES.claude!.key} key was refused` };
  return undefined;
}

/** Whether a turn's refusal was a capacity loss to switch providers over (credit or a limit, never a revoked key or an
 * ended sign-in, which nothing moves work off). */
export function capacityLostFor(event: HubEvent): boolean {
  const stop = stopIn(event.data as Record<string, unknown> | undefined);
  if (stop && stop.why !== "credit") return false;
  if (death(event.type, event.data as Record<string, unknown> | undefined, event.machineId ?? "").kind === "signed_out") return false;
  return capacityLost(event) || outage(event);
}

/** Whether the usage layer leaves the limit `event` says on `key` alone: a refusal only a person can end (a workspace
 * key out of credit or refused, or a sign-in or unkept key refused), which is handled here (./account_stop.ts,
 * ./account_look.ts), never by going on with a turn that starts a computer. An unkept account (an added endpoint or a
 * machine's own login) out of credit stays with the usage layer, which retries it. */
export function isAccountStop(event: HubEvent, key: string | undefined): boolean {
  const on = accountOf(key);
  if (on) return accountStop(event, key, "") !== undefined;
  return death(event.type, event.data as Record<string, unknown> | undefined, event.machineId ?? "").kind === "signed_out";
}

/** `accountStop` of an event of the log, with the account its thread ran on. A limit that isn't a sign-in or key
 * refusal on what isn't a workspace key is the usage layer's, whatever its words. */
export async function stopOfEvent(tx: Tx, event: HubEvent): Promise<{ stop: Stop; account?: string; person?: string } | undefined> {
  if (event.type !== "thread.failed" && event.type !== "thread.usage_limited") return undefined;
  const { machineId, threadId } = event;
  if (machineId === undefined || threadId === undefined) return undefined;
  const signedOut = death(event.type, event.data as Record<string, unknown> | undefined, machineId).kind === "signed_out";
  if (!creditsGone(event) && !signedOut) return undefined;
  const { account: key, model } = await ranOn(tx, event);
  if (event.type === "thread.usage_limited" && !accountOf(key)?.key && !signedOut) return undefined;
  const added = model !== undefined && isConnectionModel(model);
  const stop = accountStop(event, key, added ? connectionModel(model)!.connectionId : ((model && providerOfModel(model)) ?? "claude"), added ? await servedBy(tx, model) : undefined);
  if (!stop) return undefined;
  const on = accountOf(key);
  return { stop, ...(on ? { account: key! } : {}), ...(on?.person ? { person: on.person } : {}) };
}

/**
 * The account and model a thread's event was on. The account is the one on record for the thread (`thread_accounts`,
 * written where its turns are sent). A turn still under way as its thread moves to another account ends on the one it
 * began on, which its event names: that one counts when its row says this machine holds it (`sealedOn`). Any other
 * account an event names counts for none, the thread's own neither. The model is what the event says, else what the
 * thread was started on.
 */
export async function ranOn(tx: Tx, event: HubEvent): Promise<{ account?: string; model?: string }> {
  const data = event.data as { usageAccount?: unknown; model?: unknown } | undefined;
  const [row] = await tx<{ account: string | null; model: string | null }[]>`select
    (select account from thread_accounts where machine_id = ${event.machineId!} and thread_id = ${event.threadId!}) as account,
    (select data ->> 'model' from threads where machine_id = ${event.machineId!} and thread_id = ${event.threadId!}) as model`;
  const model = typeof data?.model === "string" ? data.model : (row?.model ?? undefined);
  const recorded = row?.account || endpointKey(model);
  const named = typeof data?.usageAccount === "string" && data.usageAccount !== recorded ? data.usageAccount : undefined;
  const account = named === undefined ? recorded : (await heldOn(tx, named, event.machineId!)) ? named : undefined;
  return { ...(account ? { account } : {}), ...(model ? { model } : {}) };
}

/** Whether the row of the account `key` says `machineId` holds it. */
export async function heldOn(tx: Tx, key: string, machineId: string): Promise<boolean> {
  const on = accountOf(key);
  if (!on) return false;
  const [held] = await tx`select 1 from ${rowOf(tx, on)} and data -> 'sealedOn' @> ${[{ machineId }]}::jsonb`;
  return held !== undefined;
}

export const LOOK_JOB = "vault.account_look";
export type Look = { account: string; at: string; looks: number };

/** Seconds until the next look: after 1, 2, 5 and 10 minutes, then every 15; every hour once a day has gone by, or when
 * two passes brought no completed turn (a look costs a word, a turn more than what was left). */
export function lookIn(stop: RowStop, now: number): number {
  if ((stop.passes ?? 0) > 1 || now - (parseMs(stop.at) ?? now) > 86_400_000) return 3600;
  return [60, 120, 300, 600][stop.looks] ?? 900;
}

async function markRefused(tx: Tx, clock: Clock, account: string, on: Account, row: Data, stop: Stop, machineId: string, said?: string): Promise<void> {
  const now = clock.now();
  // A key's row takes a refusal of the key before it too (a turn under way as it was saved): the first look clears it.
  const next: RowStop = { ...stop, at: isoMs(now), looks: 0, ...(row.stop?.passes ? { passes: row.stop.passes } : {}) };
  const error = typeof said === "string" && said.trim() !== "" ? oneLine(plainRefusal(said), 300) : `${stop.line}.`;
  await merge(tx, on, { stop: next, lastTest: { at: isoMs(now), machineId, ok: false, error } });
  if (on.key) await addJob(tx, LOOK_JOB, { account, at: next.at, looks: 0 } satisfies Look, lookIn(next, now));
}

/**
 * The provider refused `account`: its row says so, once until it answers again, and a workspace key is looked at.
 * "over" when its person signed in again after that turn began: the refusal was of the sign-in before, and the work goes
 * on now. Undefined for an account that isn't kept here, or no longer.
 */
export async function refused(tx: Tx, clock: Clock, account: string | undefined, stop: Stop, event: HubEvent): Promise<"stopped" | "over" | undefined> {
  const on = accountOf(account);
  if (!on) return undefined;
  // The followers hold the team's event counter when they come here: everything that locks an account's row takes it first.
  await eventsFirst(tx);
  const row = await read(tx, on, true);
  if (!row) return undefined;
  if (row.connectedAt !== undefined) {
    const begun = await beganAt(tx, event);
    if (begun !== undefined && begun <= (parseMs(row.connectedAt) ?? 0)) return "over";
  }
  if (row.stop && !row.stop.passed) return "stopped";
  const said = (event.data as { error?: { message?: unknown } } | undefined)?.error?.message;
  await markRefused(tx, clock, account!, on, row, stop, event.machineId!, typeof said === "string" ? said : undefined);
  return "stopped";
}

/** A direct API call on `account` was refused for a reason only a person can end: same row update and look job as `refused`. */
export async function refusedDirect(tx: Tx, clock: Clock, account: string, stop: Stop, machineId: string, said?: string): Promise<void> {
  const on = accountOf(account);
  if (!on) return;
  await eventsFirst(tx);
  const row = await read(tx, on, true);
  if (!row || (row.stop && !row.stop.passed)) return;
  await markRefused(tx, clock, account, on, row, stop, machineId, said);
}

/** When the turn `event` ended had begun, by the service's clock. */
async function beganAt(tx: Tx, event: HubEvent): Promise<number | undefined> {
  const run = (event.data as { runId?: unknown } | undefined)?.runId;
  if (typeof run !== "string" || event.machineId === undefined || event.threadId === undefined) return undefined;
  const [row] = await tx<{ ms: string | null }[]>`select max(created_ms) as ms from events where machine_id = ${event.machineId} and thread_id = ${event.threadId}
    and type = 'thread.started' and data #>> '{data,runId}' = ${run}`;
  return row?.ms == null ? undefined : Number(row.ms);
}

/** Why `account` takes no work now; undefined when nothing stops it. */
export async function stoppedOn(tx: Tx, account: string | undefined): Promise<RowStop | undefined> {
  const on = accountOf(account);
  const stop = on && (await read(tx, on))?.stop;
  return stop?.passed ? undefined : stop;
}

/** The recovery signature of an agent that waits for its account to answer again (src/tasks/follow.ts). */
export const ACCOUNT_STOPPED = "AccountStopped";

/**
 * Why `task`'s start waits: the account it would run on is stopped, and starting it would have a computer come up to be
 * refused. One not stopped itself yet still starts on a key out of credit while `another` provider would take it, which its
 * first refusal moves it to (src/tasks/capacity.ts); nothing moves it off a key or a sign-in that is refused.
 */
export async function startWaits(tx: Tx, task: Pick<Task, "kind" | "recovery">, account: string | undefined, another: () => Promise<boolean>): Promise<string | undefined> {
  const stop = await stoppedOn(tx, account);
  if (!stop) return undefined;
  if (stop.why === "credit" && task.kind === "write" && task.recovery?.signature !== ACCOUNT_STOPPED && (await another())) return undefined;
  return waitsWords(stop);
}

const GOES_ON = ". It goes on by itself once that is fixed.";
/** What an agent waiting for its account says in the queue. */
export const waitsWords = (stop: Stop): string => `${stop.line}${GOES_ON}`;
export const waitsOnStop = (task: Pick<Task, "queuedReason">): boolean => task.queuedReason?.endsWith(GOES_ON) === true;

/** The bots with an agent waiting for an account that takes no work now, by `machine/project`, and whose own sign-ins
 * those are: each bot is stopped with it, whatever its lead runs on. `r`: that one alone. Read as it stands, never kept.
 * Only what the asker sees: the stopped bots are shown in the lists of those who see them.
 */
export async function stoppedAgents(tx: Tx, r?: ProjectRef): Promise<Map<string, { stop: RowStop; people: string[] }>> {
  const rows = await tx<{ m: string; p: string; stop: RowStop; person: string | null }[]>`
    select distinct on (t.machine_id, t.project_id, s.stop ->> 'line', s.person) t.machine_id as m, t.project_id as p, s.stop, s.person
    from (select data -> 'stop' as stop, case when account like 'p\\_%' then split_part(account, '.', 1) end as person from claude_accounts
        where data -> 'stop' is not null and data #> '{stop,passed}' is null
      union all select data -> 'stop', split_part(account, '.', 1) from model_accounts
        where data -> 'stop' is not null and data #> '{stop,passed}' is null) s
    join tasks t on t.state = 'queued' and t.data ->> 'queuedReason' = (s.stop ->> 'line') || ${GOES_ON}
    ${r ? tx`where t.machine_id = ${r.machineId} and t.project_id = ${r.projectId}` : tx``}`;
  const out = new Map<string, { stop: RowStop; people: string[] }>();
  for (const { m, p, stop, person } of rows) {
    const had = out.get(`${m}/${p}`);
    if (!had) out.set(`${m}/${p}`, { stop, people: person === null ? [] : [person] });
    else if (person !== null && had.stop.line === stop.line) had.people.push(person);
  }
  return out;
}

/** A Test's or a look's outcome on `account`'s row as it is now. `saved`: only while the key is still the one tried.
 * True when it ended the account's stop: what waited on it goes on (`wakeSignedOut`, src/leads/signed_in.ts). */
export async function tested(tx: Tx, account: string, test: ClaudeTest, saved?: string): Promise<boolean> {
  const on = accountOf(account);
  if (!on) return false;
  await eventsFirst(tx);
  const row = await read(tx, on, true);
  if (!row || (saved !== undefined && row.updatedAt !== saved)) return false;
  const stop = test.ok && row.stop && !row.stop.passed ? { ...row.stop, passed: test.at, passes: (row.stop.passes ?? 0) + 1 } : undefined;
  await merge(tx, on, { lastTest: test, ...(stop ? { stop } : {}) });
  return stop !== undefined;
}

/** The look found no answer: the next one is queued, unless that stop is over. */
export async function lookedAgain(tx: Tx, clock: Clock, look: Look, test?: ClaudeTest): Promise<void> {
  const on = accountOf(look.account)!;
  await eventsFirst(tx);
  const stop = (await read(tx, on, true))?.stop;
  if (!stop || stop.passed || stop.at !== look.at || stop.looks !== look.looks) return;
  const next = { ...stop, looks: stop.looks + 1 };
  await merge(tx, on, { stop: next, ...(test ? { lastTest: test } : {}) });
  await addJob(tx, LOOK_JOB, { ...look, looks: next.looks }, lookIn(next, clock.now()));
}

/** The stop the look is for, while it is still wanted. */
export async function lookWanted(tx: Tx, look: Look): Promise<RowStop | undefined> {
  const stop = await stoppedOn(tx, look.account);
  return stop?.at === look.at && stop.looks === look.looks ? stop : undefined;
}

/**
 * A turn completed: its account answers, so what its row said of it is over. Only a turn begun after the refusal says so:
 * one under way since before may have had its last answer before the credit ran out. The account, when its stopped work
 * goes on now.
 */
export async function answered(tx: Tx, event: HubEvent): Promise<string | undefined> {
  if (event.machineId === undefined || event.threadId === undefined) return undefined;
  // Nearly always none: one read, and the turn's account isn't looked up.
  const [any] = await tx`select 1 from claude_accounts where data ? 'stop' or data #>> '{lastTest,ok}' = 'false'
    union all select 1 from model_accounts where data ? 'stop' limit 1`;
  if (!any) return undefined;
  const { account } = await ranOn(tx, event);
  const on = accountOf(account);
  if (!on) return undefined;
  const begun = await beganAt(tx, event);
  await eventsFirst(tx);
  const row = await read(tx, on, true);
  const since = row?.stop?.at ?? (row?.lastTest?.ok === false ? row.lastTest.at : undefined);
  if (!row || since === undefined || begun === undefined || begun <= (parseMs(since) ?? 0)) return undefined;
  await merge(tx, on, row.lastTest?.ok === false ? { lastTest: { at: event.at, machineId: event.machineId, ok: true } } : {}, true);
  return row.stop && !row.stop.passed ? account : undefined;
}

/** The chat's words for a stop on an account that is kept here: what is wrong, what ends it, and that the bot goes on
 * by itself then. */
export function stopWords(stop: Stop): string {
  const names = NAMES[stop.provider];
  const settings = "Settings › AI & models";
  const fix =
    stop.why === "credit"
      ? `Add credit in ${names?.console ?? "its console"}, or save another key in ${settings}.`
      : stop.why === "key"
        ? `An owner or admin saves a new one in ${settings}.`
        : `Sign in again in ${settings}.`;
  return `${stop.line}. ${fix} This bot goes on by itself after that.`;
}
