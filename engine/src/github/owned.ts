// Who administers an installation's account is asked again at every read of it (./app.ts `readOne`), not only when
// it is bound (./install.ts): an installation stays a team's while one of the team's people administers its account
// on GitHub.
//
// GitHub answers it to the installation itself, with no person's token: an organization's owners are
// `GET /orgs/{org}/members?role=admin`, which lists them all (concealed ones too) only to an installation holding
// the organization permission members: read, so it is asked only when the installation's own permissions say it
// holds that. A list without one of the team's people says "nobody" only when what GitHub listed is seen to hold a
// concealed member (an owner, or any member, who isn't among `GET /orgs/{org}/public_members`), or, when every
// listed membership is public, when GitHub answers 204 on a listed owner's own membership
// (`GET /orgs/{org}/members/{username}`), as it does to a requester it shows concealed members to: a list of public
// members alone is what GitHub shows anyone (with a 302 there), and says nothing. A personal account is administered by its own user,
// whose id the installation's read carries. The
// team's people are the ones who connected their GitHub (./people.ts), matched by GitHub's numeric id, which a
// rename keeps; a person removed from the team counts no more.
//
// The answer is yes, no, or not known. Not known is everything else (the permission not granted, GitHub refusing or
// not answering, a list that is cut off, names no owner at all or holds public members only) and changes nothing. A clear no starts 14 days
// (`unowned_ms`): Settings and the bots working on the account's repositories are told at once, and once more two
// days before the end; a clear yes within them ends the matter; a clear no after them unbinds the installation, as
// Remove does, so binding it again brings its repositories back as the projects have them.
//
// The people read it where they work: each time, fleetd itself says it in those bots' chats, in one sentence with
// the address of the page where the one click is, flagged for their look (`tell`). The leads hear the same, to
// answer what is asked, not to say it again. With no bot working on the account's repositories, it is said in the
// chat of the bot an owner of the team last wrote to.
import type { GithubAppTest, ProjectRef } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import { HOSTS } from "fleetd/shared/git_host";
import { settingsPath } from "fleetd/shared/settings_path";
import { isoMs } from "fleetd/hub/store/time";
import type { Tx } from "../area.ts";
import type { Config } from "../config.ts";
import { forEveryBot } from "../hidden.ts";
import { webAddress } from "../web/origin.ts";
import type { Github } from "./client.ts";

const DAY_MS = 24 * 60 * 60_000;
/** How long an installation stays bound after a read first found that none of the team's people administers its account. */
export const UNOWNED_MS = 14 * DAY_MS;
/** How long before that end the bots are told once more. */
export const REMIND_MS = 2 * DAY_MS;
/** The most pages of an organization's owners, or of its members, read (100 each): past them the list is cut off, and says no "no". */
const OWNER_PAGES = 10;

/** The GitHub user ids of the team's people who connected their GitHub: a person removed from the team has none. */
export async function connectedIds(tx: Tx): Promise<Set<number>> {
  const rows = await tx<{ id: string | null }[]>`
    select a.data ->> 'userId' as id from github_accounts a join people p on p.person_id = a.person_id where p.removed_ms is null`;
  return new Set(rows.map((r) => Number(r.id ?? Number.NaN)).filter((id) => Number.isSafeInteger(id)));
}

/**
 * Whether one of `people` (GitHub user ids) administers the account of the installation GitHub answered as `got`,
 * asked with the installation's own `token`: undefined when GitHub's answer doesn't say. Never throws.
 */
export async function administered(github: Github, token: string, got: Record<string, unknown>, people: ReadonlySet<number>): Promise<boolean | undefined> {
  const account = (got.account ?? {}) as { login?: unknown; type?: unknown; id?: unknown };
  if (typeof account.id !== "number" || typeof account.login !== "string" || account.login === "") return undefined;
  if (account.type === "User") return people.has(account.id);
  if (account.type !== "Organization") return undefined;
  // Without the permission GitHub lists an organization's public members only: that list says nothing.
  const members = ((got.permissions ?? {}) as { members?: unknown }).members;
  if (members !== "read" && members !== "write") return undefined;
  const org = `/orgs/${encodeURIComponent(account.login)}`;
  try {
    const owners = await users(github, token, `${org}/members?role=admin&`);
    if (!owners) return undefined;
    if ([...owners.ids].some((id) => people.has(id))) return true;
    // Every organization has an owner: a list with none isn't the organization's, and one cut off isn't all of it.
    if (!owners.whole || owners.ids.size === 0) return undefined;
    // A "nobody" comes only of a list seen to hold concealed members. One of public members alone, which GitHub
    // shows anyone, may lack an owner who is one of the team's people.
    const open = await users(github, token, `${org}/public_members?`);
    if (!open?.whole) return undefined;
    const concealed = (ids: ReadonlySet<number>) => [...ids].some((id) => !open.ids.has(id));
    if (concealed(owners.ids)) return false;
    const members = await users(github, token, `${org}/members?`);
    if (members && concealed(members.ids)) return false;
    // Every membership listed is public: either they all are, or GitHub shows public ones only. Its answer on one
    // listed owner's membership says which: 204 to a requester it shows concealed members to, a redirect to the
    // public list (302) to any other.
    const one = await github.send("GET", `${github.endpoints.api}${org}/members/${encodeURIComponent(owners.first)}`, { auth: { bearer: token } });
    return one.status === 204 ? false : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The ids of the users GitHub lists at `path` (which ends where the paging goes), up to `OWNER_PAGES` pages of 100:
 * not `whole` when there are more. Undefined when the answer isn't such a list.
 */
async function users(github: Github, token: string, path: string): Promise<{ ids: Set<number>; first: string; whole: boolean } | undefined> {
  const ids = new Set<number>();
  let first = "";
  for (let page = 1; page <= OWNER_PAGES; page++) {
    const answer = await github.send("GET", `${github.endpoints.api}${path}per_page=100&page=${page}`, { auth: { bearer: token } });
    if (answer.status !== 200 || !Array.isArray(answer.body)) return undefined;
    for (const member of answer.body as { id?: unknown; login?: unknown }[]) {
      if (typeof member?.id !== "number" || typeof member.login !== "string" || member.login === "") return undefined;
      ids.add(member.id);
      first ||= member.login;
    }
    if (answer.body.length < 100) return { ids, first, whole: true };
  }
  return { ids, first, whole: false };
}

type Account = { id: number; account: string; type: string };

const dayOf = (ms: number): string => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const who = (a: { account: string; type: string }) => (a.type === "Organization" ? `an owner of ${a.account} on GitHub` : `${a.account}'s owner`);
/** The one thing that keeps it, as Settings and the bots say it. */
const oneClick = (a: { account: string; type: string }) => `One click keeps it: ${who(a)} who is in this workspace connects their GitHub in Settings › Account › GitHub.`;

/** The web app's pages where the one click is, on the team: a person's own GitHub (Settings › Account), and the workspace's (Settings › Workspace › Connections). */
export type Pages = { account: string; connections: string };
export const pagesOf = (config: Pick<Config, "baseDomain" | "webOrigin">, team: string): Pages => ({
  account: webAddress(config, `/?team=${encodeURIComponent(team)}#/settings/accounts`),
  connections: webAddress(config, `/?team=${encodeURIComponent(team)}#/settings/hub/github`),
});

/** fleetd's own words are in the chat, so a lead doesn't say them again. */
const SAID = "fleetd said so in this chat, with the page to open, and flagged it for the people's look: don't repeat it, answer what they ask.";

/** One state of an account's 14 days: what the leads hear (`text`) and what fleetd says in the chats (`chat`, flagged with `flag`). */
type Line = { state: "since" | "remind" | "ended" | "again"; text: string; chat: string; flag?: string };

const sinceLine = (a: Account, endMs: number, pages: Pages): Line => ({
  state: "since",
  text: `GitHub: nobody in this workspace administers ${a.account} there any more, so on ${dayOf(endMs)} ${a.account} is taken off this workspace and fleetd stops working on its repositories. Nothing has changed yet. ${SAID} ${oneClick(a)}`,
  chat: `Nobody in this workspace administers ${a.account} on GitHub any more, so fleetd stops working on ${a.account}'s repositories on ${dayOf(endMs)} unless ${who(a)} who is in this workspace connects their GitHub: [Connect GitHub](${pages.account})`,
  flag: `GitHub: ${a.account} ends on ${dayOf(endMs)}`,
});
const remindLine = (a: Account, endMs: number, pages: Pages): Line => ({
  state: "remind",
  text: `GitHub: still nobody in this workspace administers ${a.account} there: on ${dayOf(endMs)} ${a.account} is taken off this workspace and fleetd stops working on its repositories. ${SAID} ${oneClick(a)}`,
  chat: `Still nobody in this workspace administers ${a.account} on GitHub, so in two days, on ${dayOf(endMs)}, fleetd stops working on ${a.account}'s repositories unless ${who(a)} who is in this workspace connects their GitHub: [Connect GitHub](${pages.account})`,
  flag: `GitHub: ${a.account} ends on ${dayOf(endMs)}`,
});
const endedLine = (a: Account, pages: Pages): Line => ({
  state: "ended",
  text: `GitHub: ${a.account} was taken off this workspace: for 14 days nobody in it administered ${a.account} on GitHub. fleetd can't reach its repositories now. ${SAID} An owner or admin of the workspace who administers ${a.account} on GitHub connects it again in ${settingsPath("Connections")}, and its repositories are back as they were.`,
  chat: `${a.account} was taken off this workspace, as nobody in it administered ${a.account} on GitHub for 14 days, so fleetd can't reach its repositories until an owner or admin of the workspace who administers ${a.account} on GitHub connects it again, which brings them back as they were: [Connect ${a.account} again](${pages.connections})`,
  flag: `GitHub: ${a.account} was taken off this workspace`,
});
const againLine = (a: Account): Line => ({
  state: "again",
  text: `GitHub: someone in this workspace administers ${a.account} there again, so it stays connected. fleetd said so in this chat. Nothing is left to do.`,
  chat: `${a.account} stays connected: someone in this workspace administers it on GitHub again.`,
});

type Bot = { machine_id: string; project_id: string };

/** The bot in whose chat an owner of the team last wrote from an app, archived bots aside: where an owner works. */
const ownersBot = (tx: Tx) => tx<Bot[]>`
  select q.machine_id, q.project_id from people o
  cross join lateral (
    select m.machine_id, m.project_id, m.created_ms from chat_messages m
    where m.app_sender = o.person_id and m.held = 0
      and not exists (select 1 from project_settings s where s.machine_id = m.machine_id and s.project_id = m.project_id and s.archived_ms is not null)
    order by m.created_ms desc limit 1
  ) q
  where o.role = 'owner' and o.removed_ms is null
  order by q.created_ms desc limit 1`;

/**
 * Tells the bots with a repository of the account, archived ones aside (none has one: the bot an owner last wrote
 * to), each once per state of the 14 days begun at `sinceMs`: fleetd's own line in the bot's chat (the same state
 * said twice is one line), and its lead, where a newer line stands in for an older one not read yet.
 */
const tell = (tx: Tx, clock: Clock, a: Account, sinceMs: number, line: Line): Promise<void> =>
  forEveryBot(tx, "an account's end is every bot's that works on its repositories", () => tellBots(tx, clock, a, sinceMs, line));

async function tellBots(tx: Tx, clock: Clock, a: Account, sinceMs: number, line: Line): Promise<void> {
  const working = await tx<Bot[]>`
    select r.machine_id, r.project_id from repos r
    where starts_with(lower(r.repo_key), ${`${HOSTS.github.key}/${a.account.toLowerCase()}/`})
      and not exists (select 1 from project_settings s where s.machine_id = r.machine_id and s.project_id = r.project_id and s.archived_ms is not null)
    group by r.machine_id, r.project_id order by r.machine_id, r.project_id`;
  const projects = working.length > 0 ? working : await ownersBot(tx);
  if (projects.length === 0) return;
  // Loaded here: the leads area reads this one's (./app.ts) as it loads.
  const { wakeLead } = await import("../leads/lead_wakes.ts");
  const { ensureChat } = await import("../chat/flow.ts");
  const { add, retell } = await import("../chat/messages.ts");
  for (const p of projects) {
    const r: ProjectRef = { machineId: p.machine_id, projectId: p.project_id };
    // The chat's own order: the team's events counter and the chat's row first (`ensureChat`), then the line, then
    // the chat's state told again, which is what shows the apps the flag when no lead runs to tell it.
    await ensureChat(tx, clock, r);
    await add(tx, clock, r, { author: "agent", by: "fleetd", text: line.chat, source: `github-unowned:${a.id}:${sinceMs}:${line.state}`, ...(line.flag === undefined ? {} : { nudge: line.flag }) });
    await retell(tx, clock, r);
    await wakeLead(tx, clock, r, { kind: "line", line: "train", fold: `github-unowned:${a.id}`, text: line.text });
  }
}

/**
 * Keeps what a read found about who administers the installation's account (`owned`; undefined changes nothing), in
 * the read's transaction. "ended": 14 days of nobody are over, and the caller unbinds it.
 */
export async function keepOwned(tx: Tx, clock: Clock, a: Account, owned: boolean | undefined, nowMs: number, pages: Pages): Promise<"ended" | undefined> {
  if (owned === undefined) return undefined;
  const [row] = await tx<{ unowned_ms: string | null; unowned_reminded_ms: string | null }[]>`
    select unowned_ms, unowned_reminded_ms from github_installations where installation_id = ${a.id} for update`;
  if (!row) return undefined;
  const since = row.unowned_ms === null ? undefined : Number(row.unowned_ms);
  if (owned) {
    if (since === undefined) return undefined;
    await tx`update github_installations set unowned_ms = null, unowned_reminded_ms = null where installation_id = ${a.id}`;
    await tell(tx, clock, a, since, againLine(a));
    return undefined;
  }
  if (since === undefined) {
    await tx`update github_installations set unowned_ms = ${nowMs}, unowned_reminded_ms = null where installation_id = ${a.id}`;
    await tell(tx, clock, a, nowMs, sinceLine(a, nowMs + UNOWNED_MS, pages));
    return undefined;
  }
  if (nowMs - since >= UNOWNED_MS) {
    await tell(tx, clock, a, since, endedLine(a, pages));
    return "ended";
  }
  if (nowMs - since >= UNOWNED_MS - REMIND_MS && row.unowned_reminded_ms === null) {
    await tx`update github_installations set unowned_reminded_ms = ${nowMs} where installation_id = ${a.id}`;
    await tell(tx, clock, a, since, remindLine(a, since + UNOWNED_MS, pages));
  }
  return undefined;
}

/**
 * What Settings and `github_app_get` say while an installation's 14 days run, as the App's last test (the one line
 * of its row the apps show): undefined when every account is administered by one of the team's people.
 */
export function notice(rows: readonly { account: string; account_type: string; unowned_ms: string | null }[]): GithubAppTest | undefined {
  const unowned = rows.filter((r) => r.unowned_ms !== null);
  if (unowned.length === 0) return undefined;
  const said = unowned.map((r) => {
    const a = { account: r.account, type: r.account_type };
    return `Nobody in this workspace administers ${r.account} on GitHub any more. fleetd works on its repositories until ${dayOf(Number(r.unowned_ms) + UNOWNED_MS)}, then ${r.account} is taken off this workspace. ${oneClick(a)}`;
  });
  return { at: isoMs(Math.min(...unowned.map((r) => Number(r.unowned_ms)))), ok: false, said: said.join(" ") };
}
