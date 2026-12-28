// New mail as what starts an automation. What mail it hears about, when it looks, what the reader is asked and the
// order the lead gets are the package's (fleetd/hub/automations/mail), the same as a self-hosted hub's. What is here is
// where that lives in this service:
//
// - `mail_watches`: a row for each automation that is watched now. Composio tells of its mail at one address
//   (./mail_deliveries.ts); a delivery only notes that mail came, and a minute after the first one READ looks. READ also
//   looks by itself: once an hour for what a delivery missed, every ten minutes while Composio tells of nothing yet.
// - READ asks Google for the mail since the last look, once, and gives what is new to a reader with no tools: the
//   Messages API where a watcher's look would go there (./watchers.ts `directAsk`), which starts no computer, else a
//   session with no tools. Mail that needs the person makes a run that waits for an order; the rest a run that is done.
// - One order for all that wait, while none of this automation's is open: on fleetd's computers at most one start in
//   WAKE_MS, and one order an hour for a bot past the day's limit.
// - MATCH holds each watch to what it depends on, after any change of a Google account, a connection or a bot's archive
//   (the migration's triggers add it): the watch of a bot that lost its account ends and its row says why, an archived
//   bot's ends until it is back, and a watch without a trigger at Composio gets one. A watch that is gone has its
//   trigger ended there in the background via `endMailWatch`, again until it works.
//
// Nothing here keeps a mail's text: only its id, sender, subject and the reader's line, on the run.
import type { Automation, AutomationMail, AutomationRun, AutomationRunMail, MailAccount, McpServer, ProjectRef } from "fleetd/contracts";
import type { LaunchInput, LaunchOptions } from "fleetd/hub/executor/launch_call";
import type { Mail } from "fleetd/hub/google/deliveries";
import { ComposioError, composioUser } from "fleetd/hub/google/composio";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, eventsFirst, failure, jobNow, outsideJob, type Run, type Service, type Tx } from "../area.ts";
import { TurnFailed, turns } from "../artifacts/turn.ts";
import { called, isGoogle } from "../google/server.ts";
import { paused as googlePaused, signedOut } from "../google/sign_out.ts";
import { keepSession, live, type Live } from "../google/store.ts";
import { offClaude, taskModel } from "../tasks/model_provider.ts";
import { forBot, serversFor, signedIn } from "../mcp_servers/store.ts";
import { ownGoogle } from "../plugs/own.ts";
import { composio, countGoogleCall as countCall, googleOpen as isOpen } from "../plugs/sign_in.ts";
import { directLookAsk, directLookStop, endMailWatch, type LookAsk } from "../plugs/train.ts";
import { pickProfile } from "../projects/picks.ts";
import { refusedDirect, type Stop, stoppedOn, stopWords, tested } from "../vault/account_stop.ts";
import { forLead, isRefusal } from "../vault/claude_accounts.ts";
import { changed, type Ctx, insertRun, intake, put, putRun, row, runEvent, SETTLE, wake } from "./automations.ts";
import { checkMail, CROWDED_NOTE, DAY_LIMIT, DAY_MS, invalid, lookFrom, mailOrderText, mailQuery, nextLook, randomId, readerFindings, readerPrompt, READ_MAX, runMail, storedRun, why } from "./hub.ts";
import type { Seams } from "./seams.ts";
import { dueIn } from "./watchers.ts";

export const MATCH = "automations.mail_match";
export const READ = "automations.mail_read";
/** What an instance that knows new mail lists (src/instance.ts): one is made or switched on once every live one does. */
export const NEW_MAIL = "automations.new_mail";

/** On fleetd's computers one automation starts a computer at most once in this long. */
export const WAKE_MS = 5 * 60_000;
const HOUR_MS = 60 * 60_000;
/** Pages of 50 mails a look asks Google for before it reads what they hold. */
const PAGES = 10;
/** Looks that fail in a row before its row says so. */
export const SAY_FAILS = 3;
const FAILING_NOTE = "New mail couldn't be read the last few times. fleetd keeps trying.";
const NO_CALLS = "This workspace used all its Google calls for this month, so new mail waits until the 1st (UTC).";
const NOTHING = "No new mail since the last look.";
/** What the lead hears of a mail the reader never answers for: it is never quiet because the reader failed. */
const UNCLEAR = "The reader couldn't make sense of this mail.";

// ---- which account ---------------------------------------------------------------------------------------------------

/** Why the bot can't hear new mail of the connection, in words for its row; undefined when it can. */
function lost(s: McpServer | undefined, r: ProjectRef): string | undefined {
  if (s === undefined) return "Its Google account was disconnected.";
  if (!s.enabled) return `${called(s)} was turned off in Connections.`;
  if (!s.roles.lead || !forBot(s, r)) return `This bot no longer has ${called(s)}.`;
  if (!signedIn(s)) return `${called(s)} is signed out.`;
  if (s.oauth?.missing?.includes("Gmail")) return `Gmail wasn't allowed when ${called(s)} signed in.`;
  return undefined;
}

const googlesOf = async (tx: Tx, r: ProjectRef) => (await serversFor(tx, r)).filter(isGoogle);

/** The Google accounts the bot can hear new mail of now; undefined where new mail isn't there at all. */
export async function mailAccounts(tx: Tx, service: Service, team: string, r: ProjectRef): Promise<MailAccount[] | undefined> {
  if (!(await isOn(tx, service, team))) return undefined;
  const out: MailAccount[] = [];
  for (const s of await googlesOf(tx, r)) {
    if (lost(s, r) !== undefined || !(await live(tx, s.name))) continue;
    out.push({ name: s.name, ...(s.oauth?.account === undefined ? {} : { account: s.oauth.account }) });
  }
  return out;
}

/** Composio's deliveries have an address here (COMPOSIO_WEBHOOK_SECRET), and the workspace may use Google; a team on a key of its own needs neither, as each watch can look by itself. */
const isOn = async (tx: Tx, service: Service, team: string) => ownGoogle() !== undefined || (service.config.composio?.webhookSecret !== undefined && (await isOpen(service, team, tx)));

/** Refused where new mail isn't there: made, changed or switched on again. */
export async function mailThere(tx: Tx, service: Service, team: string): Promise<void> {
  if (!(await isOn(tx, service, team))) throw new ToolError("failed", "New mail isn't available in this workspace yet.", "Use a schedule meanwhile.");
}

/** Which mail, as it is kept: checked, on an account the bot has, its only one when none is named. */
export async function mailAsked(tx: Tx, service: Service, team: string, r: ProjectRef, asked: AutomationMail): Promise<AutomationMail> {
  const mail = checkMail(asked);
  await mailThere(tx, service, team);
  const has = (await mailAccounts(tx, service, team, r)) ?? [];
  if (has.length === 0) throw invalid("This bot has no Google account that can read mail.", "A person connects Google in Connections and gives it to this bot.");
  const names = has.map((s) => (s.account === undefined ? s.name : `${s.name} (${s.account})`)).join(", ");
  if (mail.account === undefined && has.length > 1) throw invalid("This bot has more than one Google account.", `Name one as mail.account: ${names}.`);
  const one = mail.account === undefined ? has[0] : has.find((s) => s.name === mail.account || s.account?.toLowerCase() === mail.account?.toLowerCase());
  if (one === undefined) throw invalid(`This bot has no Google account ${mail.account}.`, `Use one of its own: ${names}.`);
  return { ...mail, account: one.name };
}

// ---- the watch -------------------------------------------------------------------------------------------------------

type Row = {
  automation_id: string; server: string; account_id: string; address: string | null; query: string; trigger_id: string | null; started_ms: string; look_ms: string;
  told_ms: string | null; due_ms: string; crowded: boolean; woke_ms: string; order_ms: string; fails: number;
};
type Watch = {
  automationId: string; server: string; accountId: string; address?: string; query: string; triggerId?: string; startedMs: number; lastLookMs: number;
  toldMs?: number; dueMs: number; crowded: boolean; wokeMs: number; orderMs: number; fails: number;
};
const watchOf = (w: Row): Watch => ({
  automationId: w.automation_id,
  server: w.server,
  accountId: w.account_id,
  ...(w.address === null ? {} : { address: w.address }),
  query: w.query,
  ...(w.trigger_id === null ? {} : { triggerId: w.trigger_id }),
  startedMs: Number(w.started_ms),
  lastLookMs: Number(w.look_ms),
  ...(w.told_ms === null ? {} : { toldMs: Number(w.told_ms) }),
  dueMs: Number(w.due_ms),
  crowded: w.crowded,
  wokeMs: Number(w.woke_ms),
  orderMs: Number(w.order_ms),
  fails: w.fails,
});
const COLUMNS = "automation_id, server, account_id, address, query, trigger_id, started_ms, look_ms, told_ms, due_ms, crowded, woke_ms, order_ms, fails";

/** The automation's watch; its automation's row is locked before it. */
async function watching(tx: Tx, id: string): Promise<Watch | undefined> {
  const [w] = await tx<Row[]>`select ${tx.unsafe(COLUMNS)} from mail_watches where automation_id = ${id}`;
  return w && watchOf(w);
}

/** When it looks next, and the job for then. `after`: not before. `ran`: the look under way, whose job is spent. */
async function plan(tx: Tx, id: string, o: { after?: number; ran?: number } = {}): Promise<void> {
  const w = await watching(tx, id);
  if (w === undefined) return;
  let due = Math.max(o.after ?? 0, nextLook({ ...w, pushed: w.triggerId !== undefined }));
  if (due === o.ran) due++;
  if (due === w.dueMs) return;
  await tx`update mail_watches set due_ms = ${due} where automation_id = ${id}`;
  await addJob(tx, READ, { automationId: id, dueMs: due }, await dueIn(tx, due));
}

/** Watches from now, on the account its connection runs on. MATCH has Composio tell of its mail, once this commits. */
export async function startWatch(c: Ctx, a: Automation): Promise<void> {
  const { tx } = c;
  await tx`delete from mail_watches where automation_id = ${a.automationId}`;
  const server = a.mail?.account ?? "";
  const account = await live(tx, server);
  const now = c.clock.now();
  if (a.mail !== undefined && account) {
    await tx`insert into mail_watches (automation_id, server, account_id, address, query, started_ms, look_ms, due_ms)
      values (${a.automationId}, ${server}, ${account.accountId}, ${(await addressOf(tx, a, server)) ?? null}, ${mailQuery(a.mail)}, ${now}, ${now}, 0)`;
    await plan(tx, a.automationId);
  }
  await jobNow(tx, MATCH, {});
}

/** The Google address the bot's connection is signed in to. */
const addressOf = async (tx: Tx, a: Automation, server: string) => (await googlesOf(tx, a.projectRef)).find((s) => s.name === server)?.oauth?.account;

/** Ends the watch; what of it still waits for an order goes with it. */
export async function endWatch(c: Ctx, id: string, because: string): Promise<void> {
  await c.tx`delete from mail_watches where automation_id = ${id}`;
  const rows = await c.tx<{ data: AutomationRun }[]>`select data from automation_runs where automation_id = ${id} and state in ('queued', 'running') and workstream_id is null`;
  for (const { data } of rows) await putRun(c.tx, storedRun({ ...data, state: "stopped", why: why(because), endedAt: isoMs(c.clock.now()) }));
}

/** Refused when the bot can't hear mail of its account now: what a person who switches it on reads. */
export async function requireAccount(c: Ctx, a: Automation): Promise<void> {
  const no = await lostNow(c.tx, a);
  if (no !== undefined) throw invalid(no, "Fix that in Connections, then switch it on again.");
}

async function lostNow(tx: Tx, a: Automation): Promise<string | undefined> {
  const name = a.mail?.account;
  const no = lost((await googlesOf(tx, a.projectRef)).find((s) => s.name === name), a.projectRef);
  return no ?? ((await live(tx, name ?? "")) === undefined ? "Its Google account was disconnected." : undefined);
}

const archived = async (tx: Tx, r: ProjectRef) =>
  (await tx`select 1 from project_settings where machine_id = ${r.machineId} and project_id = ${r.projectId} and archived_ms is not null`).length > 0;

/** Says `note` on its row, or takes it off. */
async function setNote(c: Ctx, a: Automation, note: string | undefined): Promise<void> {
  if (a.note === note) return;
  const { note: _, ...rest } = a;
  await put(c.tx, { ...rest, ...(note === undefined ? {} : { note }) } as Automation);
  await changed(c, a, note === undefined ? "reads mail as before" : `says: ${note}`, "hub");
}

/** Switched off by itself, its row saying why: a person, or the lead when one asks in chat, switches it on again. */
async function stopItself(c: Ctx, a: Automation, because: string): Promise<void> {
  await put(c.tx, { ...a, paused: true, note: because, updatedAt: isoMs(c.clock.now()) });
  await endWatch(c, a.automationId, because);
  await changed(c, a, `stopped: ${because}`, "hub");
}

/** MATCH: every watch of the workspace held to what it depends on, then a trigger at Composio for each without one. */
async function match(seams: Seams, { service, team, clock }: Omit<Run, "tx">): Promise<void> {
  const wanting = await service.db.transaction(team, async (tx) => {
    const c: Ctx = { tx, clock, seams };
    const ids = await tx<{ id: string }[]>`select automation_id as id from automations where data ? 'mail' and paused = 0 order by n`;
    const out: (Watch & Live)[] = [];
    for (const { id } of ids) {
      const a = await row(tx, id, true);
      if (!a?.mail || a.paused) continue;
      if (await archived(tx, a.projectRef)) {
        await endWatch(c, id, "The bot was archived.");
        continue;
      }
      const no = await lostNow(tx, a);
      if (no !== undefined) {
        await stopItself(c, a, no);
        continue;
      }
      const account = (await live(tx, a.mail.account ?? "")) as Live;
      const w = await watching(tx, id);
      const address = await addressOf(tx, a, a.mail.account ?? "");
      // Connected again, to another Google account or to one that can't be told: nobody asked it to hear about that mail.
      if (w !== undefined && w.accountId !== account.accountId && (address === undefined || w.address?.toLowerCase() !== address.toLowerCase())) {
        await stopItself(c, a, `Its connection is ${address ?? "another account"} now, no longer ${w.address ?? "the one it was"}. Switch it on to hear about that mail.`);
        continue;
      }
      if (w === undefined) await startWatch(c, a);
      // Connected again: the same watch on the account it is now.
      else if (w.accountId !== account.accountId) await tx`update mail_watches set account_id = ${account.accountId}, trigger_id = null where automation_id = ${id}`;
      const now = await watching(tx, id);
      if (now !== undefined && now.triggerId === undefined) out.push({ ...now, ...account });
    }
    return out;
  });
  // No address for deliveries: each looks by itself.
  const own = ownGoogle();
  if (own ? !(await own.tellsMail(service, team)) : service.config.composio?.webhookSecret === undefined) return;
  let failed: ComposioError | undefined;
  for (const w of wanting) {
    let triggerId: string;
    try {
      triggerId = (await composio(service).watchMail({ userId: composioUser(team, w.personId), accountId: w.accountId, query: w.query })).triggerId;
    } catch (error) {
      if (!(error instanceof ComposioError)) throw error;
      if (error.kind === "expired") await service.db.transaction(team, (tx) => ended(tx, service, w));
      // Its key may not: `tellsMail` says when it is asked again.
      else if (own && error.kind === "refused") break;
      else failed = error;
      continue;
    }
    await service.db.transaction(team, async (tx) => {
      await tx`select 1 from automations where automation_id = ${w.automationId} for update`;
      const kept = await tx`update mail_watches set trigger_id = ${triggerId} where automation_id = ${w.automationId} and account_id = ${w.accountId}
        and query = ${w.query} and trigger_id is null returning 1`;
      // Switched off or changed meanwhile: what was just made ends, unless another uses it.
      if (kept.length === 0) await endTrigger(tx, triggerId, w.accountId);
      else await plan(tx, w.automationId);
    });
  }
  // The job runs again on its backoff; until then each looks by itself.
  if (failed !== undefined) throw new Error(`Composio didn't take a watch (${failed.kind}): ${failed.message}`);
}

/** Ends the trigger in the background, unless a watch uses it by then. */
export const endTrigger = (tx: Tx, triggerId: string, accountId: string) => endMailWatch(tx, triggerId, accountId);

/**
 * Ends a trigger no watch uses any more (via `endMailWatch`), its workspace deleted or not. `false`: not yet. Two watches of
 * one account and search get one trigger, so while MATCH waits, which may be giving this one to a watch, it stays; and
 * one a watch has again is that one's.
 */
export async function eraseWatch(service: Service, team: string, triggerId: string): Promise<boolean> {
  const held = await service.db.transaction(team, async (tx) => {
    if ((await tx`select 1 from jobs where kind = ${MATCH} limit 1`).length > 0) return "wait";
    return (await tx`select 1 from mail_watches where trigger_id = ${triggerId} limit 1`).length > 0 ? "used" : undefined;
  });
  if (held === "wait") return false;
  if (held === undefined) await composio(service).unwatchMail(triggerId);
  return true;
}

/** Google ended the sign-in of the watch's account: said as an agent's call says it, and MATCH ends its watches. */
async function ended(tx: Tx, service: Service, w: { server: string; accountId: string }): Promise<void> {
  if ((await live(tx, w.server))?.accountId === w.accountId) await signedOut(tx, service, w.server, "Google ended the sign-in");
}

// ---- a look ----------------------------------------------------------------------------------------------------------

/** Who reads the mail: the Messages API, or a session with no tools, which may need a computer started. */
type Reader = { ask: LookAsk } | { input: Omit<LaunchInput, "prompt" | "clientRequestId">; options: LaunchOptions };
type Look = { a: Automation; w: Watch; account: Live; address?: string; reader: Reader; starts: boolean };

/** Google has no more calls for this workspace this month. */
class NoCalls extends Error {}
/** No model account, or no machine, reads for this bot now: its row says which. */
class NoReader extends Error {}

const manualLook = async (tx: Tx, id: string): Promise<AutomationRun | undefined> => {
  const [r] = await tx<{ data: AutomationRun }[]>`select data from automation_runs where automation_id = ${id} and state = 'running' and workstream_id is null order by n limit 1`;
  return r && storedRun(r.data);
};

/** What READ needs, or undefined when this look isn't one any more, or has to come later. */
async function begin(c: Ctx, id: string, dueMs: number): Promise<Look | string | undefined> {
  const { tx } = c;
  const a = await row(tx, id, true);
  const w = await watching(tx, id);
  if (!a?.mail || w === undefined || w.dueMs !== dueMs) return undefined;
  const now = c.clock.now();
  if (now < dueMs) {
    await addJob(tx, READ, { automationId: id, dueMs }, await dueIn(tx, dueMs));
    return undefined;
  }
  const account = await live(tx, w.server);
  if ((await lostNow(tx, a)) !== undefined || !account || account.accountId !== w.accountId || (await archived(tx, a.projectRef))) {
    await jobNow(tx, MATCH, {});
    await plan(tx, id, { after: now + HOUR_MS, ran: dueMs });
    return undefined;
  }
  const r = a.projectRef;
  const options: LaunchOptions = { role: "plain", mcp: { userServers: false, servers: [] }, onlyTools: [], ...(a.askedBy ? { payer: { person: a.askedBy.personId } } : {}) };
  let profile = "legacy";
  await tx`savepoint mail_profile`;
  try {
    profile = await pickProfile(tx, c.clock, r, "agents");
    await tx`release savepoint mail_profile`;
  } catch {
    await tx`rollback to savepoint mail_profile`;
  }
  const claude = offClaude(await taskModel(tx, { profile })) ? undefined : await forLead(tx, r, r.machineId, a.askedBy?.personId);
  if (isRefusal(claude)) return claude.message;
  if (claude !== undefined) options.claudeAccount = claude;
  const ask = await directLookAsk(tx, r, claude, "", options, []);
  const starts = ask === undefined && r.machineId === RUNNER_ID;
  // Reading would start a computer again too soon: what came waits with what comes meanwhile. Run now doesn't wait.
  if (starts && now < w.wokeMs + WAKE_MS && (await manualLook(tx, id)) === undefined) {
    await plan(tx, id, { after: w.wokeMs + WAKE_MS, ran: dueMs });
    return undefined;
  }
  const address = await addressOf(tx, a, w.server);
  const reader: Reader = ask
    ? { ask }
    : { input: { projectId: r.projectId, profile, runtimeMode: "approval-required", title: [...`fleetd new mail: ${a.name}`].slice(0, 80).join("") }, options };
  return { a, w, account, reader, starts, ...(address === undefined ? {} : { address }) };
}

/** The mail since the last look that the reader hasn't seen, oldest first: PAGES of it from `page` on, newest first at
 * Google, and the page after them when there is more. Each page is one of the workspace's Google calls. */
async function unread(service: Service, team: string, l: Look, from?: string): Promise<{ mails: Mail[]; page?: string }> {
  const { personId, session, ...at } = l.account;
  const as = { ...at, userId: composioUser(team, personId) };
  const found = new Map<string, Mail>();
  let page = from;
  let kept = session;
  for (let n = 0; n < PAGES; n++) {
    const left = await countCall(service, team);
    if (left === undefined) throw new NoCalls(NO_CALLS);
    if (left === 0) await service.db.transaction(team, (tx) => googlePaused(tx, service));
    const got = await composio(service).mailSince({ ...as, ...(kept === undefined ? {} : { session: kept }) }, l.w.query, lookFrom(l.w), page);
    if (got.session !== kept) {
      kept = got.session;
      l.account = { ...l.account, session: kept };
      await service.db.transaction(team, (tx) => keepSession(tx, l.account.accountId, got.session));
    }
    for (const m of got.mails) if (m.atMs === 0 || m.atMs >= l.w.startedMs) found.set(m.messageId, m);
    page = got.page;
    if (page === undefined) break;
  }
  const seen = await service.db.transaction(team, (tx) => tx<{ id: string }[]>`select message_id as id from mail_messages where automation_id = ${l.w.automationId} and read`);
  for (const { id } of seen) found.delete(id);
  return { mails: [...found.values()].sort((x, y) => x.atMs - y.atMs), ...(page === undefined ? {} : { page }) };
}

type Said = { found: Map<string, string | undefined>; costUsd?: number };

/** What the reader says of one batch, and what it cost where that is known. An answer that can't be used is asked for
 * again in two halves, down to one mail, which then goes to the lead. */
async function readerSays(service: Service, team: string, seams: Seams, l: Look, mails: readonly Mail[]): Promise<Said> {
  const prompt = readerPrompt(l.a.prompt, mails, l.address);
  let text: string;
  let costUsd: number | undefined;
  if ("ask" in l.reader) ({ text, costUsd } = await seams.watch.direct(service, team, { ...l.reader.ask, prompt }));
  else {
    const input: LaunchInput = { ...l.reader.input, prompt, clientRequestId: `fleetd-mail:${team}:${l.w.automationId}:${crypto.randomUUID()}` };
    text = await turns(service).turn.run(service, team, l.a.projectRef, l.a.askedBy?.personId, input, l.reader.options);
  }
  const cost = costUsd === undefined ? {} : { costUsd };
  const found = readerFindings(text, mails);
  if (typeof found !== "string") return { found, ...cost };
  if (mails.length === 1) return { found: new Map([[mails[0]!.messageId, UNCLEAR]]), ...cost };
  const half = Math.ceil(mails.length / 2);
  const [one, two] = [await readerSays(service, team, seams, l, mails.slice(0, half)), await readerSays(service, team, seams, l, mails.slice(half))];
  const costs = [costUsd, one.costUsd, two.costUsd].filter((c) => c !== undefined);
  return { found: new Map([...one.found, ...two.found]), ...(costs.length === 0 ? {} : { costUsd: costs.reduce((x, y) => x + y, 0) }) };
}

/** The automation and its watch, locked, while they are still what the look began with. */
async function same(c: Ctx, l: Look): Promise<{ a: Automation; w: Watch } | undefined> {
  const a = await row(c.tx, l.w.automationId, true);
  const w = await watching(c.tx, l.w.automationId);
  return a && w && w.startedMs === l.w.startedMs && w.query === l.w.query && w.accountId === l.w.accountId ? { a, w } : undefined;
}

/** One batch read: its mails marked, and its run, which waits for an order when one of them needs the person. */
async function keep(c: Ctx, l: Look, mails: readonly Mail[], { found, costUsd }: Said): Promise<boolean> {
  const now = await same(c, l);
  if (now === undefined) return false;
  const { tx } = c;
  const id = l.w.automationId;
  const ms = c.clock.now();
  const ids = mails.map((m) => ({ id: m.messageId }));
  await tx`insert into mail_messages (automation_id, message_id, at_ms, read) select ${id}, x.id, ${ms}, true from jsonb_to_recordset(${ids}::jsonb) as x(id text)
    on conflict (team_id, automation_id, message_id) do update set read = true`;
  const newest = mails.at(-1) as Mail;
  const last = runMail(newest);
  const lastMail = { at: isoMs(newest.atMs || ms), from: last.from, subject: last.subject };
  // A look at much mail reads the newest pages first.
  const a: Automation = now.a.lastMail !== undefined && now.a.lastMail.at > lastMail.at ? now.a : { ...now.a, lastMail };
  if (a !== now.a) await put(tx, a);
  const manual = await manualLook(tx, id);
  const state = mails.some((m) => found.get(m.messageId) !== undefined) ? "queued" : "done";
  const run = storedRun({
    ...(manual ?? { runId: randomId("ar_"), automationId: id, trigger: "mail", at: isoMs(ms) }),
    state,
    mails: mails.map((m) => runMail(m, found.get(m.messageId))),
    ...(state === "queued" ? {} : { endedAt: isoMs(ms) }),
    ...(costUsd === undefined ? {} : { costUsd }),
  });
  if (manual) await putRun(tx, run);
  else await insertRun(tx, run);
  if (state === "done") await runEvent(c, a, run, `${mails.length} new, nothing that needs you`);
  return true;
}

/** Mail the bot has heard of in the last day. */
async function dayCount(tx: Tx, r: ProjectRef, now: number): Promise<number> {
  const [n] = await tx<{ n: string }[]>`select count(*) as n from mail_messages m join automations a on a.team_id = m.team_id and a.automation_id = m.automation_id
    where a.machine_id = ${r.machineId} and a.project_id = ${r.projectId} and m.at_ms > ${now - DAY_MS}`;
  return Number(n?.n ?? 0);
}

/** The account stop carried by a failed direct look or tool-less session turn, if any. */
const stopOf = (error: unknown): Stop | undefined => (error instanceof TurnFailed ? error.stop : directLookStop(error));

/** A look that got all there was: when the next one is, and an order for what waits. */
async function looked(c: Ctx, l: Look, lookMs: number, missed: boolean, read: number): Promise<void> {
  const now = await same(c, l);
  if (now === undefined) return;
  const { tx } = c;
  const id = l.w.automationId;
  const ms = c.clock.now();
  const crowded = (await dayCount(tx, now.a.projectRef, ms)) >= DAY_LIMIT;
  await tx`update mail_watches set look_ms = ${lookMs}, told_ms = case when told_ms > ${lookMs} then told_ms end, crowded = ${crowded}, fails = 0,
    woke_ms = ${l.starts && read > 0 ? lookMs : now.w.wokeMs} where automation_id = ${id}`;
  await tx`delete from mail_messages where automation_id = ${id} and at_ms < ${Math.min(ms - DAY_MS, l.w.lastLookMs) - HOUR_MS}`;
  await setNote(c, now.a, crowded ? CROWDED_NOTE : undefined);
  const manual = await manualLook(tx, id);
  if (manual) {
    const run = storedRun({ ...manual, state: "done", why: NOTHING, endedAt: isoMs(ms) });
    await putRun(tx, run);
    await runEvent(c, now.a, run, "no new mail");
  }
  // Composio told of nothing though mail had come a while before: its trigger may be gone, so it is asked for again.
  if (missed) {
    await tx`update mail_watches set trigger_id = null where automation_id = ${id}`;
    await jobNow(tx, MATCH, {});
  }
  await plan(tx, id, { ran: l.w.dueMs });
  await deliverMail(c, id, l.starts && read > 0);
  if ("ask" in l.reader && l.w.fails > 0 && read > 0 && (await stoppedOn(tx, "hub"))) {
    if (await tested(tx, "hub", { at: isoMs(ms), machineId: RUNNER_ID, ok: true })) {
      const { wakeSignedOut } = await import("../leads/signed_in.ts");
      await wakeSignedOut(tx, c.clock, "hub");
    }
  }
}

/** A look that failed: it comes again after a wait that doubles up to an hour, and what is read already isn't lost. */
async function lookFailed(c: Ctx, service: Service, l: Look, error: unknown): Promise<void> {
  const now = await same(c, l);
  if (now === undefined) return;
  const { tx } = c;
  const id = l.w.automationId;
  const ms = c.clock.now();
  const said = error instanceof Error ? error.message : String(error);
  const stop = stopOf(error);
  const stopNote = stop && stopWords(stop);
  if (stop && "ask" in l.reader) await refusedDirect(tx, c.clock, "hub", stop, RUNNER_ID, said);
  if (error instanceof ComposioError && error.kind === "expired") await ended(tx, service, l.w);
  const spent = error instanceof NoCalls || (error instanceof ComposioError && error.kind === "quota");
  const fails = spent ? now.w.fails : now.w.fails + 1;
  if (!spent) console.warn(`new mail of ${id} wasn't read (${fails}): ${error instanceof ComposioError ? error.kind : failure(error)}`);
  await tx`update mail_watches set fails = ${fails} where automation_id = ${id}`;
  const manual = await manualLook(tx, id);
  if (manual) {
    const run = storedRun({ ...manual, state: "failed", why: why(stopNote ?? said), endedAt: isoMs(ms) });
    await putRun(tx, run);
    await runEvent(c, now.a, run, "failed: its mail couldn't be read");
  } else if (stopNote !== undefined && now.a.note !== stopNote) {
    const run = storedRun({ runId: randomId("ar_"), automationId: id, trigger: "mail", at: isoMs(ms), state: "failed", why: why(stopNote), endedAt: isoMs(ms) });
    await insertRun(tx, run);
    await runEvent(c, now.a, run, "failed: its mail couldn't be read");
  }
  const a = (await row(tx, id)) as Automation;
  if (spent) await setNote(c, a, NO_CALLS);
  else if (stopNote !== undefined) await setNote(c, a, stopNote);
  else if (error instanceof NoReader) await setNote(c, a, said);
  else if (fails >= SAY_FAILS) await setNote(c, a, FAILING_NOTE);
  const wait = spent ? HOUR_MS : Math.min(60_000 * 2 ** (fails - 1), HOUR_MS);
  await plan(tx, id, { after: ms + wait, ran: l.w.dueMs });
  await deliverMail(c, id, false);
}

/** READ: one look. A try that dies with its instance is made again, and what it had read isn't read twice. */
async function look(seams: Seams, { service, team, clock }: Omit<Run, "tx">, d: { automationId: string; dueMs: number }): Promise<void> {
  const at = <T>(work: (c: Ctx) => Promise<T>) => service.db.transaction(team, (tx) => work({ tx, clock, seams }));
  const l = await at(async (c) => {
    const got = await begin(c, d.automationId, d.dueMs);
    if (typeof got !== "string") return got;
    const [a, w] = [(await row(c.tx, d.automationId)) as Automation, (await watching(c.tx, d.automationId)) as Watch];
    await lookFailed(c, service, { a, w, account: { accountId: w.accountId, authConfigId: "", personId: "" }, reader: { input: { projectId: "", title: "" } as never, options: {} as never }, starts: false }, new NoReader(got));
    return undefined;
  });
  if (l === undefined) return;
  const lookMs = clock.now();
  try {
    let [missed, read] = [false, 0];
    let page: string | undefined;
    // Only when no page is left has it looked: one that ends before that looks again from where it began.
    do {
      const got = await unread(service, team, l, page);
      page = got.page;
      missed ||= l.w.triggerId !== undefined && (await undelivered(service, team, l, got.mails, lookMs));
      for (let i = 0; i < got.mails.length; i += READ_MAX) {
        const batch = got.mails.slice(i, i + READ_MAX);
        const said = await readerSays(service, team, seams, l, batch);
        if (!(await at((c) => keep(c, l, batch, said)))) return;
      }
      read += got.mails.length;
    } while (page !== undefined);
    await at(async (c) => {
      if ("ask" in l.reader && l.w.fails > 0 && read > 0) await eventsFirst(c.tx);
      await looked(c, l, lookMs, missed, read);
    });
  } catch (error) {
    await at(async (c) => {
      if (stopOf(error) !== undefined) await eventsFirst(c.tx);
      await lookFailed(c, service, l, error);
    });
  }
}

/** Whether mail that came ten minutes ago or more was never told of, though the watch was there by then. */
async function undelivered(service: Service, team: string, l: Look, mails: readonly Mail[], now: number): Promise<boolean> {
  const old = mails.filter((m) => m.atMs > l.w.startedMs + 10 * 60_000 && m.atMs < now - 10 * 60_000).map((m) => ({ id: m.messageId }));
  if (old.length === 0) return false;
  const told = await service.db.transaction(team, (tx) => tx`select 1 from mail_messages where automation_id = ${l.w.automationId} and delivered and message_id in
    (select x.id from jsonb_to_recordset(${old}::jsonb) as x(id text))`);
  return told.length < old.length;
}

// ---- the order -------------------------------------------------------------------------------------------------------

/** One order for every run that waits, once none of the automation's is open; `awake`: this look started the computer. */
export async function deliverMail(c: Ctx, id: string, awake = false): Promise<AutomationRun | undefined> {
  const { tx } = c;
  const a = await row(tx, id, true);
  const w = await watching(tx, id);
  if (!a || a.paused || w === undefined) return undefined;
  const open = await tx`select 1 from automation_runs where automation_id = ${id} and state = 'running' and workstream_id is not null limit 1`;
  if (open.length > 0) return undefined;
  const waiting = (await tx<{ data: AutomationRun }[]>`select data from automation_runs where automation_id = ${id} and state = 'queued' order by at_ms, n`).map((r) => storedRun(r.data));
  const first = waiting[0];
  if (first === undefined) return undefined;
  const now = c.clock.now();
  const hosted = a.projectRef.machineId === RUNNER_ID;
  // Counted now: an order that closes while a look still reads much mail doesn't make one for each part of it.
  const crowded = (await dayCount(tx, a.projectRef, now)) >= DAY_LIMIT;
  const at = Math.max(hosted && !awake ? w.wokeMs + WAKE_MS : 0, crowded ? w.orderMs + HOUR_MS : 0);
  if (at > now) {
    await addJob(tx, SETTLE, { projectRef: a.projectRef }, await dueIn(tx, at));
    return undefined;
  }
  const mails: AutomationRunMail[] = waiting.flatMap((r) => (r.mails ?? []).filter((m) => m.finding !== undefined));
  const address = await addressOf(tx, a, w.server);
  const text = mailOrderText({ automation: a, runId: first.runId, account: w.server, ...(address === undefined ? {} : { address }), mails, ...(crowded ? { crowded: true } : {}) });
  const opened = await intake(c, a, text, first.runId);
  for (const run of waiting) {
    const { why: _, ...r } = run;
    // The order names one run for the mails it has no room for: that one lists them all.
    const all = run === first ? { mails: [...(run.mails ?? []), ...mails.filter((m) => !run.mails?.some((x) => x.messageId === m.messageId))] } : {};
    await putRun(tx, storedRun("workstreamId" in opened ? { ...r, ...all, state: "running", workstreamId: opened.workstreamId } : { ...r, state: "failed", why: why(opened.error), endedAt: isoMs(now) }));
  }
  const [head] = await tx<{ data: AutomationRun }[]>`select data from automation_runs where run_id = ${first.runId}`;
  const run = storedRun(head!.data);
  if (run.workstreamId === undefined) await runEvent(c, a, run, "failed: its order could not be opened");
  else {
    await tx`update mail_watches set order_ms = ${now}, woke_ms = ${hosted ? now : w.wokeMs} where automation_id = ${id}`;
    await wake(c, run);
  }
  return run;
}

/** Run now: looks at once, whatever its next look. Its run waits as running, with no order yet. */
export async function lookNow(tx: Tx, id: string, now: number): Promise<void> {
  await tx`update mail_watches set due_ms = ${now} where automation_id = ${id}`;
  await addJob(tx, READ, { automationId: id, dueMs: now });
}

/** Looks again soon for active watches whose last read failed, once a model account works again (../leads/signed_in.ts). */
export async function wakeMail(tx: Tx, clock: Clock): Promise<void> {
  const now = clock.now();
  const rows = await tx<{ id: string }[]>`select w.automation_id as id from mail_watches w join automations a on a.automation_id = w.automation_id
    where a.paused = 0 and w.fails > 0 and w.due_ms > ${now} and coalesce(a.data ->> 'note', '') <> ${NO_CALLS} order by w.automation_id`;
  for (const { id } of rows) await lookNow(tx, id, now);
}

// ---- a delivery ------------------------------------------------------------------------------------------------------

/** A delivery's mail noted for each watch of the trigger, in its workspace's transaction; whether it is new to one. */
export async function told(c: Ctx, triggerId: string, accountId: string, messageId: string): Promise<boolean> {
  const { tx } = c;
  const ids = await tx<{ id: string }[]>`select automation_id as id from mail_watches where trigger_id = ${triggerId} and account_id = ${accountId} order by automation_id`;
  if (ids.length === 0) {
    // A trigger nobody here watches by: it ends, so it tells of nothing more.
    await endTrigger(tx, triggerId, accountId);
    return true;
  }
  const now = c.clock.now();
  let fresh = false;
  for (const { id } of ids) {
    await tx`select 1 from automations where automation_id = ${id} for update`;
    const w = await watching(tx, id);
    if (w?.triggerId !== triggerId) continue;
    const [noted] = await tx<{ read: boolean }[]>`insert into mail_messages (automation_id, message_id, at_ms, delivered) values (${id}, ${messageId}, ${now}, true)
      on conflict (team_id, automation_id, message_id) do update set delivered = true where not mail_messages.delivered returning read`;
    if (noted === undefined) continue;
    fresh = true;
    if (noted.read) continue;
    await tx`update mail_watches set told_ms = coalesce(told_ms, ${now}) where automation_id = ${id}`;
    // One that fails waits out its backoff.
    if (w.fails === 0) await plan(tx, id);
  }
  return fresh;
}

/** Composio ended the trigger by itself: each watch of it gets a new one, or ends with the account. */
export async function triggerEnded(tx: Tx, triggerId: string, accountId: string): Promise<void> {
  const gone = await tx`update mail_watches set trigger_id = null where trigger_id = ${triggerId} and account_id = ${accountId} returning 1`;
  if (gone.length > 0) await jobNow(tx, MATCH, {});
}

export const mailJobs = (seams: Seams) => ({
  [MATCH]: outsideJob((run) => match(seams, run), { key: () => "mail" }),
  [READ]: outsideJob((run, job) => look(seams, run, job.data as { automationId: string; dueMs: number }), { key: (job) => `mail:${(job.data as { automationId: string }).automationId}` }),
});
