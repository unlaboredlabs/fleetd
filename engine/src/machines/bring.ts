// Before a computer leaves the team (./remove.ts), the work only it has. A bot whose repo is on no GitHub works in a folder
// of its own: its files and its whole Git history are kept in the workspace's storage (src/leads/history.ts), for the
// next computer it runs on. A repo with a host is cloned again there, so what may not be on the host is counted: commits
// on any branch or worktree, and stashes. Whatever couldn't be brought or checked is named, and nothing is removed until
// the person says so (`force`). Copies are only added here, so a removal cut off halfway is simply asked for again.
import { createHash } from "node:crypto";
import type { ProjectRef } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { awayRemotes } from "fleetd/shared/history_copy";
import { CAP_FOLDER_COPY, CAP_GIT_HISTORY } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { byKey, type Call, failure, perInstance, type Tx } from "../area.ts";
import { earlierFolders, heldFolder, pullFolder } from "../leads/folders.ts";
import { pullHistory, worksOn } from "../leads/history.ts";
import { machineLink } from "../link/area.ts";
import { repos } from "../projects/store.ts";
import { forCaller, hiddenFrom } from "../seeing.ts";
import { ExecutorError } from "../tasks/executor/index.ts";
import { within } from "../tasks/work/bind.ts";
import { LINKED } from "../tasks/work/index.ts";
import { botKey } from "../viewer.ts";

/** How long a removal looks and copies, all of it: the apps wait 100 s for the whole removal. Copies under way go on after
 * it, for the next try. Tests set a shorter one. */
export const WAIT = { ms: 45_000 };
/** How long git may take to count what may not be on a repo's host. */
const COUNT_MS = 20_000;
/** The bots looked at together. */
const AT_ONCE = 4;
const LATER = "try again in a few minutes";

/** A bot with work only on the computer, and why it couldn't be brought. `seen`: whoever removes it sees the bot. */
export type Unbrought = { title: string; why: string; seen: boolean };
/** What `bring` left behind, and the folders it looked at (`onIt`). */
export type Brought = { lost: Unbrought[]; looked: ReadonlySet<string> };

type Bot = {
  ref: ProjectRef;
  title: string;
  seen: boolean;
  /** Its own folder there, when it is a repo with no host or none known: `repo` once the workspace knew it as one,
   * `before` when the bot works elsewhere since, `earlier` those it took the place of. */
  folder?: { repo: boolean; before: boolean; path?: string; earlier: string[] };
  /** Whose history it is, in words: a repo added to a bot is named. */
  history: string;
  /** The folders there of its repos with a host. */
  hosted: string[];
};
type Link = { linked: boolean; capabilities: readonly string[] } | undefined;

type Row = {
  machine_id: string; project_id: string; title: string | null; root: string | null;
  owner_machine: string | null; owner_project: string | null; owner_title: string | null; repo: string | null; repo_key: string | null;
};

/** Every folder of a bot on `m`, a repo added to a bot with the bot it is of (`owner_*`). None of a bot being deleted. */
const onIt = (tx: Tx, m: string) => tx<Row[]>`
  select p.machine_id, p.project_id, p.data ->> 'title' as title,
    case when p.machine_id = ${m} then p.data ->> 'workspaceRoot' else c.workspace_root end as root,
    r.machine_id as owner_machine, r.project_id as owner_project, r.name as repo, r.repo_key,
    (select o.data ->> 'title' from projects o where o.machine_id = r.machine_id and o.project_id = r.project_id) as owner_title
  from projects p
  left join leads l on l.machine_id = p.machine_id and l.project_id = p.project_id
  left join repos r on r.checkout_machine_id = p.machine_id and r.checkout_project_id = p.project_id and not (r.machine_id = p.machine_id and r.project_id = p.project_id)
  left join project_checkouts c on c.run_machine_id = ${m} and ((c.bot_machine_id = p.machine_id and c.bot_project_id = p.project_id and c.repo_name = '')
    or (c.bot_machine_id = r.machine_id and c.bot_project_id = r.project_id and c.repo_name = r.name))
  where (p.machine_id = ${m} or c.run_machine_id is not null or l.thread_machine = ${m})
    and not exists (select 1 from project_erases e where (e.machine_id = p.machine_id and e.project_id = p.project_id) or (e.machine_id = r.machine_id and e.project_id = r.project_id))
  order by p.data ->> 'title', p.project_id`;
const keyOf = (row: Row) => botKey({ machineId: row.machine_id, projectId: row.project_id });

/** Whether `m` has a folder now that wasn't there when `looked` was. */
export const cameSince = async (tx: Tx, m: string, looked: ReadonlySet<string>) => (await onIt(tx, m)).some((row) => !looked.has(keyOf(row)));

/** The bots with a folder on `m`, those the person sees first, and what the computer can be asked. */
async function there(tx: Tx, caller: Call["caller"], m: string): Promise<{ bots: Bot[]; link: Link; looked: Set<string> }> {
  const rows = (await onIt(tx, m)).map((row) => ({
    row,
    ref: { machineId: row.machine_id, projectId: row.project_id },
    owner: { machineId: row.owner_machine ?? row.machine_id, projectId: row.owner_project ?? row.project_id },
  }));
  const hidden = await hiddenFrom(tx, byKey(caller), rows.map((x) => x.owner));
  const seen = (x: (typeof rows)[number]) => !hidden.has(botKey(x.owner));
  const counted = new Set<string>();
  const bots: Bot[] = [];
  for (const x of [...rows.filter(seen), ...rows.filter((x) => !seen(x))]) {
    const { row, ref } = x;
    const list = await repos.of(tx, ref);
    const own = list.find((r) => r.checkout.projectId === ref.projectId);
    const added = own === undefined && row.repo !== null;
    // One of its added repos on no host is a folder of its own here.
    const extras = await tx<{ workspace_root: string }[]>`select workspace_root from project_checkouts c
      where bot_machine_id = ${ref.machineId} and bot_project_id = ${ref.projectId} and run_machine_id = ${m} and repo_name <> '' and updated_ms > 0
        and not exists (select 1 from repos r where r.machine_id = c.bot_machine_id and r.project_id = c.bot_project_id and r.name = c.repo_name and r.repo_key is null)`;
    const hosted = [
      ...(own?.repoKey && row.root ? [row.root] : []),
      ...list.flatMap((r) => (r !== own && r.repoKey && r.checkout.machineId === m && r.path ? [r.path] : [])),
      ...extras.map((r) => r.workspace_root),
    ].filter((path) => !counted.has(path) && counted.add(path));
    bots.push({
      ref,
      title: row.owner_title ?? row.title ?? ref.projectId,
      seen: seen(x),
      history: row.repo ? `the Git history of its repo ${row.repo}` : "its Git history",
      hosted,
      ...(own?.repoKey || (added && row.repo_key) ? {} : { folder: { repo: own !== undefined || added, before: !(await worksOn(tx, ref, m)), ...(row.root ? { path: row.root } : {}), earlier: await earlierFolders(tx, ref.projectId, m) } }),
    });
  }
  return { bots, link: await machineLink(tx, m), looked: new Set(rows.map((x) => keyOf(x.row))) };
}

/** Why the computer didn't answer, in a person's words. */
const reason = (error: unknown): string => {
  if (error instanceof ExecutorError) return error.extra.nodeMessage ?? (error.kind === "not_connected" ? "the computer went offline" : error.message);
  return error instanceof Error ? error.message : failure(error);
};

const counts = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : what === "stash" ? "es" : "s"}`;

/** Runs git in `path` on `m`, for what it says; throws why it couldn't. */
const gitIn = (call: Omit<Call, "tx">, m: string, path: string, until: number) => async (args: string[]) => {
  const out = await within(LINKED.git(call.service, call.team, m, path, args), Math.max(0, Math.min(COUNT_MS, until - Date.now())));
  if (out === undefined) throw new Error("the computer didn't answer");
  if (out.code !== 0) throw new Error(`git failed there: ${out.out.trim().split("\n").at(-1) ?? ""}`);
  return out.out;
};

/**
 * Has the repo in `path` take in what the folder `earlier`, whose place it took (../leads/folders.ts `putBack`), has on
 * its branches, tags and newest stash, so that comes along in its history, the branches as `earlier-<folder>/…`. What
 * can't come that way, in words; nothing when the person deleted that folder.
 */
async function takeIn(call: Omit<Call, "tx">, m: string, path: string, earlier: string, until: number): Promise<string | undefined> {
  const git = gitIn(call, m, path, until);
  const as = createHash("sha256").update(earlier).digest("hex").slice(0, 8);
  try {
    const changed = await git(["-C", earlier, "status", "--porcelain"]);
    await git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", earlier, `+refs/heads/*:refs/heads/earlier-${as}/*`, `+refs/*:refs/fleetd/earlier/${as}/*`]);
    const loose = Number(await git(["-C", earlier, "rev-list", "--count", "--all", "--not", "--glob=refs/*"]));
    const stashes = Number(await git(["-C", earlier, "rev-list", "--count", "--walk-reflogs", "--ignore-missing", "refs/stash", "--"]));
    const only = [
      ...(changed.trim() ? ["changes that aren't committed"] : []),
      ...(loose > 0 ? [`${counts(loose, "commit")} on no branch`] : []),
      ...(stashes > 1 ? [`${counts(stashes - 1, "stash")} below its newest`] : []),
    ];
    return only.length === 0 ? undefined : `its earlier folder ${earlier} has ${only.join(" and ")}`;
  } catch (error) {
    if (reason(error).includes("No such file or directory")) return undefined;
    return `whether its earlier folder ${earlier} has work of its own couldn't be checked: ${reason(error)}`;
  }
}

/** What the repo in `path` on `m` has that may not be on its host, in words; undefined when nothing. */
async function unpushed(call: Omit<Call, "tx">, m: string, path: string, until: number): Promise<string | undefined> {
  const git = gitIn(call, m, path, until);
  try {
    // What git knows of a remote that is gone, or of one on the computer itself, is on no host.
    const away = awayRemotes(await git(["remote", "-v"]));
    const [commits, stashes] = (
      await Promise.all([
        // Every branch, tag and worktree's commit. A stash is a commit or three of its own, so those are counted apart.
        git(["rev-list", "--count", "--exclude=refs/stash", "--all", "--not", ...away.map((name) => `--remotes=${name}`)]),
        git(["rev-list", "--count", "--walk-reflogs", "--ignore-missing", "refs/stash", "--"]),
      ])
    ).map((out) => Number(out.trim())) as [number, number];
    if (!Number.isSafeInteger(commits) || !Number.isSafeInteger(stashes)) throw new Error("git's answer there can't be read");
    const only = [...(commits > 0 ? [counts(commits, "commit")] : []), ...(stashes > 0 ? [counts(stashes, "stash")] : [])];
    return only.length === 0 ? undefined : `${only.join(" and ")} in ${path} may not be on the repo's host`;
  } catch (error) {
    return `whether everything in ${path} is on the repo's host couldn't be checked: ${reason(error)}`;
  }
}

/** Copies under way by team, computer and bot: a removal asked for again waits for them, then looks at the bot anew. */
const underWay = perInstance(() => new Map<string, Promise<Kept>>());
/** Why something of the bot couldn't be kept, and whether anything was kept now that wasn't before; `files` when its files are still to be. */
type Kept = { why?: string; moved: boolean; files?: true };

/** Keeps the bot's Git history and its files, those only where it works, and only with a history that moved once `again`. */
async function keep(call: Omit<Call, "tx">, m: string, { ref, folder, history }: Bot, link: Link, again: boolean): Promise<Kept> {
  const nothing = { moved: false };
  if (!folder) return nothing;
  const { service, team } = call;
  const where = folder.path ? ` in ${folder.path}` : "";
  const lost = (why: string): Kept => ({ ...nothing, why: folder.before ? `whether ${history}${where} is anywhere else couldn't be checked: ${why}` : `${history} couldn't be copied: ${why}` });
  // Nobody ever said this folder is a repo, and the computer can't be asked.
  if (!link?.linked) return folder.repo ? lost(`${m} is offline`) : nothing;
  if (!link.capabilities.includes(CAP_GIT_HISTORY)) return folder.repo ? lost(`fleetd on ${m} is too old for that: update it first`) : nothing;
  let pulled: Awaited<ReturnType<typeof pullHistory>>;
  try {
    pulled = await pullHistory(service, team, ref, m, folder.path);
  } catch (error) {
    return lost(reason(error));
  }
  if (pulled.other) return { ...nothing, why: `${history}${where}, where it worked before, may be nowhere else` };
  const left = pulled.left ? { why: `${history} was copied without ${pulled.left}` } : {};
  if (folder.before || (again && !pulled.moved)) return { ...left, moved: pulled.moved };
  try {
    if (!link.capabilities.includes(CAP_FOLDER_COPY)) throw new Error(`fleetd on ${m} is too old for that: update it first`);
    await pullFolder(service, team, ref, m, await service.db.transaction(team, (tx) => heldFolder(tx, ref.projectId, m)), true);
  } catch (error) {
    return { moved: pulled.moved, files: true, why: `its files as they are now couldn't be copied: ${reason(error)}` };
  }
  return { ...left, moved: true };
}

/**
 * Brings what only `m` has of its bots, and names each bot of which something couldn't be. It looks again until nothing
 * has moved, also when something is lost: what was committed, or which bot came, while others were copied comes along too. No transaction is open.
 */
export async function bring(call: Omit<Call, "tx">, m: string): Promise<Brought> {
  if (m === RUNNER_ID) return { lost: [], looked: new Set() };
  const joined = underWay(call.service);
  const until = Date.now() + WAIT.ms;
  const copied = new Set<string>();
  const told = new Map<string, string[]>();
  for (;;) {
    const { bots, link, looked } = await call.service.db.transaction(call.team, (tx) => there(tx, call.caller, m));
    let moved = false;
    const work = async (bot: Bot): Promise<string[]> => {
      if (!bot.folder && bot.hosted.length === 0) return [];
      const key = `${call.team}/${m}/${botKey(bot.ref)}`;
      if (Date.now() >= until) return told.get(key) ?? [`there was no time left to look at its work there: ${LATER}`];
      const before = joined.get(key);
      const copying = forCaller(async () => {
        await before;
        const { path, earlier } = bot.folder ?? { earlier: [] };
        const whys: (string | undefined)[] = [];
        if (path && link?.linked) for (const folder of earlier) whys.push(await takeIn(call, m, path, folder, until));
        const kept = await keep(call, m, bot, link, copied.has(key));
        const why = [kept.why, ...whys].filter((x) => x !== undefined).join("; ");
        return why ? { ...kept, why } : kept;
      });
      joined.set(key, copying);
      void copying.finally(() => joined.get(key) === copying && joined.delete(key)).catch(() => {});
      const [kept, ...hosted] = await Promise.all([
        within(copying, until - Date.now()),
        ...bot.hosted.map((path) => (link?.linked ? unpushed(call, m, path, until) : `whether everything in ${path} is on the repo's host couldn't be checked: ${m} is offline`)),
      ]);
      if (kept?.moved) moved = true;
      if (kept && !kept.files) copied.add(key);
      const whys = [kept ? kept.why : `its files and Git history are still being copied: ${LATER}`, ...hosted].filter((why) => why !== undefined);
      if (whys.length > 0) told.set(key, whys);
      else told.delete(key);
      return whys;
    };
    const whys: string[][] = [];
    let next = 0;
    const lane = async () => {
      for (let i = next++; i < bots.length; i = next++) whys[i] = await work(bots[i]!);
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, bots.length) }, lane));
    const lost = bots.flatMap(({ title, seen }, i) => (whys[i]!.length > 0 ? [{ title, seen, why: whys[i]!.join("; ") }] : []));
    if (!moved) return { lost, looked };
  }
}

/** Each bot by its title, and those the person doesn't see by their number. */
const named = (lost: readonly Unbrought[]): string => {
  const unseen = lost.filter((x) => !x.seen).length;
  return [...lost.filter((x) => x.seen).map((x) => `${x.title}: ${x.why}.`), ...(unseen > 0 ? [`The same goes for ${counts(unseen, "bot")} you don't have access to.`] : [])].join(" ");
};

/** The refusal to remove `m` while it would lose what only it has. */
export const wouldLose = (m: string, lost: readonly Unbrought[]): ToolError =>
  new ToolError("invalid", `Nothing was removed yet: some work may be only on ${m}. ${named(lost)}`, `Fix what is named and remove ${m} again, or, once the person agrees to leave that work on ${m}, call machine_remove with force: true.`);

/** What a removal that went on anyway says it left behind. */
export const leftBehind = (m: string, lost: readonly Unbrought[]): string => `left only on ${m}: ${named(lost)}`;
