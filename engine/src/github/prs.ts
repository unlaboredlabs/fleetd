// The PR views (the hub's hub/prs): a project's PRs (`pr_list`) and one PR in detail (`pr_get`, `pr_files`, `pr_diff`),
// fleetd's records joined with what GitHub says. Read-only; owns no table and runs no loop. The join, the paging and
// GitHub's shapes are the hub's own, imported (fleetd/hub/prs/*).
//
// What the hub leans on that an instance doesn't have:
// - `gh` on the hub's machine, as the App where it reaches and as the machine's login elsewhere. Here GitHub is read
//   over HTTP as the team's own App (./index.ts `forRepo`); a repository it isn't installed on says so as the
//   view's `githubError`, there being no machine login to fall back on but a self-hosted fleetd's (./login.ts). A repo on another git host is read by the
//   team's client there (src/hosts/index.ts), in the same shapes and through the same cache.
// - A short cache of GitHub's answers in memory. It stays one, per instance and per team (`perInstance`): an
//   instance that has none asks GitHub, which is all a lost cache costs. A burst of calls for one answer shares one
//   read. An app's list doesn't wait for GitHub while one of the last day is kept: it gets that, and an event once the
//   read behind it says something else (`tellListed`). Someone who goes on down the list gets each page from what was
//   read of the closed PRs so far (`Walk`), and the pages after it are read ahead (`readAhead`). Both the first pages
//   and the closed PRs read so far are also in `github_reads` (./told.ts), for an instance that has none of its own: one
//   just started, or one that nobody asked for them yet.
// - The train's records and the review gate's verdicts in its own database. The changes and trains are the train
//   area's (src/train/records.ts); the verdicts and what holds a Change in review are behind ./seams.ts.
import { changeLabel, commitUrl, hostOf, isOwn, prUrl } from "fleetd/shared/git_host";
import type { Change, ChangeThread, PrCouncil, PrDiffOutput, PrFilesOutput, PrGetOutput, PrListOutput, PrQueueStep, PrReviewEntry, ProjectRef, ChangeState } from "fleetd/contracts";
import * as join from "fleetd/hub/prs/join";
import { listPage, PR_FILES_PAGE, PR_LIST_MAX, type PageReader } from "fleetd/hub/prs/page";
import { DETAIL_TTL_MS, ERROR_TTL_MS, type GhDetail, type GhFile, type GhPage, type GhPull, type GhReview, LIST_TTL_MS, PATCH_MAX_BYTES, type Read, readDetail, readPage, str, num } from "fleetd/hub/prs/shapes";
import { companyDisplay } from "fleetd/hub/reviews/panel_rules";
import { prKey } from "fleetd/hub/reviews/verdict_input";
import { isoMs } from "fleetd/hub/store/time";
import { clip } from "fleetd/hub/train/text";
import { companyOf, shortName } from "fleetd/shared/ai_models";
import { endpointNames } from "../projects/connections.ts";
import { redact } from "fleetd/shared/redact";
import { ToolError } from "fleetd/shared/errors";
import { step } from "fleetd/shared/timing";
import { allows, type Call, type Caller, jobNow, perInstance, projectExists, requireRole, type Service, type Tx } from "../area.ts";
import { isUpFront, together } from "../db.ts";
import { forCaller } from "../seeing.ts";
import { append } from "../events.ts";
import { type HostClient, hostClient, onGithub } from "../hosts/index.ts";
import { lanePage, type LaneRow } from "../tasks/lane_page.ts";
import { dispatchPlan, type Run } from "../train/plan.ts";
import { reviewAssignment } from "../train/amend.ts";
import { REVIEW_AMEND } from "../train/planned.ts";
import { actions } from "../train/actions.ts";
import { CLOSE_DRAFT } from "../train/draft.ts";
import { recordOf } from "../train/history.ts";
import * as own from "../train/own.ts";
import { mayMerge } from "../train/changes.ts";
import * as records from "../train/records.ts";
import { shipping } from "../train/stranded.ts";
import { type ChangeThreads, defaultThreads, listThreads } from "../train/threads.ts";
import { GithubError, unanswered } from "./client.ts";
import { type Deps, reposToken } from "./app.ts";
import { type forRepo, repoClient } from "./index.ts";
import { NoLogin } from "./login.ts";
import { pullDetail, pullFiles, pullsPage } from "./pulls.ts";
import * as told from "./told.ts";
import { holds, type Verdict, verdicts } from "./seams.ts";
import { settingsPath } from "../settings_path.ts";

/** Tasks read per project to name PR writers and reviewers. */
const PROJECT_TASKS = 500;
/** Changes read per project. */
const PROJECT_CHANGES = 200;
/**
 * How old a list of GitHub's an app is shown at once, while a new one is read: the app reads again when that brought
 * something new (`tellListed`). An older one, or a caller that hears no events, waits for GitHub.
 */
export const LIST_SHOWN_MS = told.KEPT_MS;
/** An instance's own list older than this may be behind another instance's: it looks for that one first (`stored`). */
export const LIST_OWN_MS = 10 * 60_000;
/** A first page an instance read is stored for the others this often at most. */
const LIST_STORED_MS = 60_000;
/** The closed PRs read so far are stored for the others once they are this many times what was stored: a person going down thousands of them writes them a few times, not once a page. Newer ones, no more of them, are stored after LIST_OWN_MS. */
const WALK_GROWN = 1.25;
/** What `github_reads` holds of a repo for the list: its first pages, and its closed PRs as far down as they were read. */
const STORED = { open: "shown:open", closed: "shown:closed", walk: "shown:walk" };
/** Pages of the list read ahead of someone who goes on down it. */
const PAGES_AHEAD = 5;
/** Queue moves read per PR. */
const PR_HISTORY = 30;
/**
 * What each instance keeps of GitHub's answers, all teams together, in bytes of JSON: a files page alone can be tens
 * of MiB, so the cap is on bytes, not entries. Past it the least recently used go first; an answer bigger than
 * ENTRY_MAX_BYTES is answered and not kept.
 */
export const KEPT_BYTES = { lists: 8 * 1024 * 1024, details: 8 * 1024 * 1024, files: 48 * 1024 * 1024 };
export const ENTRY_MAX_BYTES = 4 * 1024 * 1024;

// --- GitHub's answers, read as the team's App and kept a short while ---

type Entry<T> = { value?: T; okMs: number; error?: [string, number]; bytes: number; storedMs?: number };

const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "");

export class Kept<T> {
  readonly entries = new Map<string, Entry<T>>();
  readonly asking = new Map<string, Promise<Read<T>>>();
  /** What the entries hold, in bytes. */
  bytes = 0;

  constructor(private readonly maxBytes: number) {}

  get(key: string, now: number, ttl: number): Read<T> | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    // Used again: to the back of the line.
    this.entries.delete(key);
    this.entries.set(key, e);
    const fresh = e.error ? now - e.error[1] < ERROR_TTL_MS : e.value !== undefined && now - e.okMs < ttl;
    return fresh ? said(e) : undefined;
  }

  /** The last answer GitHub gave, when that is less than `ms` ago, with why a later read failed. */
  last(key: string, now: number, ms: number): Read<T> | undefined {
    const e = this.entries.get(key);
    return e?.value !== undefined && now - e.okMs < ms ? said(e) : undefined;
  }

  put(key: string, result: { value: T } | { error: string }, now: number): Read<T> {
    const e = this.entries.get(key) ?? { okMs: 0, bytes: 0 };
    this.entries.delete(key);
    this.bytes -= e.bytes;
    if ("value" in result) {
      e.value = result.value;
      e.okMs = now;
      delete e.error;
    } else {
      // An older value stays: the views show it with the reason the refresh failed.
      e.error = [result.error, now];
    }
    e.bytes = sizeOf(e.value) + (e.error ? e.error[0].length : 0);
    const answer = said(e);
    if (e.bytes > ENTRY_MAX_BYTES) return answer;
    this.entries.set(key, e);
    this.bytes += e.bytes;
    for (const [oldest, old] of this.entries) {
      if (this.bytes <= this.maxBytes) break;
      this.entries.delete(oldest);
      this.bytes -= old.bytes;
    }
    return answer;
  }
}

function said<T>(e: Entry<T>): Read<T> {
  return { ...(e.value !== undefined ? { value: e.value } : {}), ...(e.error ? { error: e.error[0] } : {}) };
}

/** The closed PRs of a repo as far down as they were read, newest first: `next` reads on (none: that is all), `sinceMs` is when the first of them was read. */
type Walked = GhPage & { sinceMs: number };
/** `Walked` as an instance keeps it, with how many of them it last stored, or found stored, and when. */
type Walking = Walked & { stored: number; storedMs: number };

/** How far a bot's list was read ahead: the pages asked for past the first, those read ahead, where the last of these ended, and whether a read is on. */
type Ahead = { asked: number; read: number; at: join.RowKey; on: boolean };

const kept = perInstance(() => ({ walks: new Kept<Walking>(KEPT_BYTES.lists), ahead: new Kept<Ahead>(256 * 1024), lists: new Kept<GhPage>(KEPT_BYTES.lists), details: new Kept<GhDetail>(KEPT_BYTES.details), files: new Kept<GhFile[]>(KEPT_BYTES.files) }));

/** Why GitHub couldn't be read, in words a person can act on (the hub's `explain`, for HTTP). */
function explained(error: unknown): string {
  if (!(error instanceof GithubError)) return "GitHub answered in a shape fleetd doesn't read.";
  if (error instanceof NoLogin) return error.shown;
  if (error.status === 404 || error.status === 422) return "GitHub doesn't know this repository or PR, or the signed-in account can't see it.";
  if (error.message.includes("rate limit")) return "GitHub's rate limit is reached; fleetd asks again in a minute.";
  if (unanswered(error)) return `GitHub couldn't be read: ${clip(error.message, 200)}`;
  return clip(error.message, 300);
}

const notInstalled = (repo: string) => `The workspace's GitHub App isn't installed on ${repo}: an admin installs it there (${settingsPath("Connections")}).`;

/**
 * What the views read GitHub through, for one team. With `behind`, a list GitHub gave in the last LIST_SHOWN_MS, to
 * this instance or another, is answered at once and read again meanwhile: `behind` gets that read, true when it left
 * something else to answer with.
 */
export class PrReads implements PageReader {
  constructor(
    private readonly deps: Deps,
    private readonly service: Service,
    private readonly team: string,
    private readonly behind?: Promise<boolean>[],
  ) {}

  /**
   * The cached answer for `key`, else one read of it, by `fetch` on GitHub and by `there` on another host: a burst of
   * calls for the same key shares it. `subject`: where every instance's last one is stored.
   */
  private async cached<T extends object>(
    cache: Kept<T>,
    key: string,
    ttl: number,
    repo: string,
    fetch: (at: NonNullable<Awaited<ReturnType<typeof forRepo>>>) => Promise<T>,
    there: (client: HostClient) => Promise<Read<T>>,
    behind?: Promise<boolean>[],
    subject?: string,
  ): Promise<Read<T>> {
    const full = JSON.stringify([this.team, key]);
    const now = this.service.clock.now();
    const hit = cache.get(full, now, ttl);
    if (hit) return hit;
    const ask = () => this.asked(cache, full, repo, fetch, there, subject);
    // Another host's repo that was disconnected has no answer, not even an older one (`elsewhere`): it always waits.
    if (!behind || !onGithub(repo)) return ask();
    if (subject !== undefined && !cache.last(full, now, LIST_OWN_MS)) {
      const stored = await this.service.db.transaction(this.team, (tx) => told.lastRead<T>(tx, repo, subject, now));
      if (stored && stored.readMs > (cache.entries.get(full)?.okMs ?? 0)) cache.put(full, { value: stored.data }, stored.readMs);
      const fresh = cache.get(full, now, ttl);
      if (fresh) return fresh;
    }
    const old = cache.last(full, now, LIST_SHOWN_MS);
    if (!old) return ask();
    const was = JSON.stringify(old);
    // Nobody waits for it: it takes the shared pool's connections, not those kept for people.
    // News is only what the next call is answered with: a failure that isn't kept would be told again after each call.
    behind.push(forCaller(ask).then(() => JSON.stringify(cache.last(full, this.service.clock.now(), LIST_SHOWN_MS)) !== was));
    return old;
  }

  /** One read of `full`, which every caller of it meanwhile shares. */
  private asked<T extends object>(cache: Kept<T>, full: string, repo: string, fetch: (at: NonNullable<Awaited<ReturnType<typeof forRepo>>>) => Promise<T>, there: (client: HostClient) => Promise<Read<T>>, subject?: string): Promise<Read<T>> {
    const already = cache.asking.get(full);
    // Another call's read, or one ahead: its steps are not this call's.
    if (already) return step("github", "a read already on", () => already);
    const asking = (async () => {
      if (!onGithub(repo)) return this.elsewhere(cache, full, repo, there);
      const minted = await reposToken(this.deps, this.service, this.team, [repo]);
      const { login } = this.deps;
      if (!login && !minted) {
        if (!this.deps.app) return cache.put(full, { error: notInstalled(repo) }, this.service.clock.now());
        // Transient failure reading the installation or minting a token (outage, DB error, lost lease): never report
        // it as "not installed" and never cache it for ERROR_TTL_MS.
        const old = cache.entries.get(full)?.value;
        return { ...(old !== undefined ? { value: old } : {}), error: "GitHub couldn't be read right now; try again in a moment." };
      }
      if (!login && minted && "refused" in minted) {
        if (subject !== undefined) await this.store(repo, async (tx) => { for (const s of Object.values(STORED)) await told.forget(tx, repo, s); });
        return cache.put(full, { error: notInstalled(repo) }, this.service.clock.now());
      }
      const readMs = this.service.clock.now();
      let result: { value: T } | { error: string };
      try {
        const as = (token: string) => repoClient(this.service, this.team, repo, token, this.deps);
        const app = minted && "token" in minted ? as(minted.token) : undefined;
        result = { value: await fetch(login ? await login.over(app, as) : app!) };
      } catch (error) {
        result = { error: explained(error) };
      }
      const answer = cache.put(full, result, this.service.clock.now());
      if (subject !== undefined && "value" in result) {
        const e = cache.entries.get(full);
        // One too big to keep: the older one stored isn't shown again and again in its place.
        if (!e) await this.store(repo, (tx) => told.forget(tx, repo, subject));
        else if (e.storedMs === undefined || readMs - e.storedMs >= LIST_STORED_MS) {
          e.storedMs = readMs;
          await this.store(repo, (tx) => told.keep(tx, repo.toLowerCase(), subject, readMs, e.value!));
        }
      }
      return answer;
    })().finally(() => cache.asking.delete(full));
    cache.asking.set(full, asking);
    return asking;
  }

  /** What the other instances find of `repo`'s lists. Only they miss it when it isn't written: the answer doesn't fail for it. */
  async store(repo: string, write: (tx: Tx) => Promise<unknown>): Promise<void> {
    try {
      await this.service.db.transaction(this.team, write);
    } catch (error) {
      console.warn(`pr_list: the list of ${repo} wasn't stored: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** `cached`'s read of a repo on another host, whose client says what failed. One the team hasn't connected has no answer, not even an older one. */
  private async elsewhere<T>(cache: Kept<T>, full: string, repo: string, ask: (client: HostClient) => Promise<Read<T>>): Promise<Read<T>> {
    let client: HostClient;
    try {
      client = await hostClient(this.service, this.team, repo);
    } catch (error) {
      if (error instanceof ToolError) return { error: `${error.message}.` };
      const old = cache.entries.get(full)?.value;
      return { ...(old !== undefined ? { value: old } : {}), error: `${hostOf(repo).name} couldn't be read right now; try again in a moment.` };
    }
    const { value, error } = await ask(client);
    return cache.put(full, value !== undefined ? { value } : { error: `${hostOf(repo).name} couldn't be read: ${clip(error ?? "it gave no answer", 200)}` }, this.service.clock.now());
  }

  /** A page of the repo's open PRs (`closed` false) or of its closed and merged ones, most recently updated first. */
  page(repo: string, closed: boolean, after?: string): Promise<Read<GhPage>> {
    const key = JSON.stringify([repo.toLowerCase(), closed ? "closed" : "open", after ?? null]);
    return this.cached(kept(this.service).lists, key, LIST_TTL_MS, repo, async ({ github, auth }) => {
      try {
        return readPage(await pullsPage(github, auth, repo, closed, after));
      } catch (error) {
        throw error instanceof GithubError ? error : new GithubError((error as Error).message);
      }
    }, (client) => client.page(repo, closed, after), this.behind, after === undefined && onGithub(repo) ? STORED[closed ? "closed" : "open"] : undefined);
  }

  /** One PR's detail. */
  detail(repo: string, number: number, version?: string): Promise<Read<GhDetail & { held?: boolean }>> {
    const key = JSON.stringify([repo.toLowerCase(), number, version]);
    return this.cached(kept(this.service).details, key, DETAIL_TTL_MS, repo, async ({ github, auth }) => {
      const raw = await pullDetail(github, auth, repo, number) as { labels?: { nodes?: { name: string }[] } };
      const d = readDetail(raw);
      if (!d) throw new Error("shape");
      return { ...d, held: raw.labels?.nodes?.some((l) => l.name.toLowerCase() === "hold") };
    }, (client) => client.detail(repo, number));
  }

  /** The checked commit against its exact parent, including after the branch has gone. */
  comparison(row: own.OwnChange): Promise<Read<GhFile[]>> {
    const { repo, landing } = row;
    const base = landing?.base ?? row.base;
    const head = landing?.sha ?? row.tip;
    if (!head) return Promise.resolve({ error: "Waiting for the first commit of this change." });
    const key = JSON.stringify([repo, "compare", base, head]);
    return this.cached(kept(this.service).files, key, landing ? Number.MAX_SAFE_INTEGER : DETAIL_TTL_MS, repo, async ({ github, auth }) => {
      const raw = await github.rest("GET", `/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`, { auth, reads: true }) as { files?: unknown };
      return readFiles(raw.files);
    }, async () => ({ error: "Only GitHub supports this comparison." }));
  }

  /** Page `page` (0-based, 100 files each) of the PR's files at `head`, kept until it falls out of the cache. */
  files(repo: string, number: number, head: string, page: number): Promise<Read<GhFile[]>> {
    const key = JSON.stringify([repo.toLowerCase(), number, head, page]);
    return this.cached(kept(this.service).files, key, Number.MAX_SAFE_INTEGER, repo, async ({ github, auth }) => {
      const v = await pullFiles(github, auth, repo, number, page);
      return readFiles(v);
    }, async (client) => {
      const { value, error } = await client.files(repo, number, head, page);
      return value ? { value: value.map((f) => (f.patch != null && Buffer.byteLength(f.patch) > PATCH_MAX_BYTES ? { ...f, patch: null } : f)) } : { error: error ?? "it gave no files" };
    });
  }
}

function readFiles(v: unknown): GhFile[] {
  if (!Array.isArray(v)) throw new Error("shape");
  return v.map((f: Record<string, unknown>) => {
    if (typeof f?.filename !== "string") throw new Error("shape");
    const patch = typeof f.patch === "string" && Buffer.byteLength(f.patch) <= PATCH_MAX_BYTES ? f.patch : null;
    return { filename: f.filename, previous_filename: (f.previous_filename as string | null | undefined) ?? null, status: str(f.status), additions: num(f.additions), deletions: num(f.deletions), patch };
  });
}

/**
 * `reads` for a list read past its first page. A bot's closed PRs come 50 at a time, and each page of the list starts
 * at the first of them again: without this, a page far down asked for every one of them in turn, all of them of GitHub
 * once the first page there had changed. Here the first of GitHub's pages that reaches down to where they were read
 * before, in the last LIST_SHOWN_MS and by any instance, gives all that was read below it too. Until one does, they are
 * read on as before.
 */
class Walk implements PageReader {
  private readonly down = new Map<string, Omit<Walked, "next"> & { joined: boolean }>();
  private readonly looked = new Set<string>();

  constructor(
    private readonly reads: PrReads,
    private readonly service: Service,
    private readonly team: string,
  ) {}

  async page(repo: string, closed: boolean, after?: string): Promise<Read<GhPage>> {
    const read = await this.reads.page(repo, closed, after);
    // Another host's list is never shown older than it is (`cached`). An open PR may have closed since; a closed one
    // that changed is at the top of the list again, reopened of the open one, which stands over what is kept here.
    if (!closed || !onGithub(repo) || !read.value || read.error !== undefined) return read;
    const key = JSON.stringify([this.team, repo.toLowerCase()]);
    const so = after === undefined ? { pulls: [], sinceMs: this.service.clock.now(), joined: false } : this.down.get(key);
    if (!so) return read;
    this.down.set(key, so);
    const was = await this.known(key, repo);
    const rest = was && !so.joined ? below(so.pulls, read.value, was.pulls) : [];
    const given: GhPage = rest.length ? { pulls: [...read.value.pulls, ...rest], ...on(was!.next) } : read.value;
    so.pulls = [...so.pulls, ...given.pulls];
    if (rest.length) Object.assign(so, { joined: true, sinceMs: was!.sinceMs });
    // What reads on from GitHub's first page as it is now takes the place of what was kept once it holds all of that.
    const more = was ? so.joined && (so.pulls.length > was.pulls.length || isoMsOf(so.pulls[0]!) > isoMsOf(was.pulls[0]!)) : after !== undefined;
    if (more || (was && !so.joined && so.pulls.length > was.pulls.length)) this.keep(key, repo, { pulls: so.pulls, ...on(given.next), sinceMs: so.sinceMs }, was);
    return { value: given };
  }

  /** The closed PRs as last read, by this instance or, when it has none, by another. */
  private async known(key: string, repo: string): Promise<Walking | undefined> {
    const walks = kept(this.service).walks;
    const now = this.service.clock.now();
    const recent = <W extends Walked>(w: W | undefined) => (w && w.pulls.length && now - w.sinceMs < LIST_SHOWN_MS ? w : undefined);
    const own = recent(walks.last(key, now, LIST_SHOWN_MS)?.value);
    if (own || this.looked.has(key)) return own;
    this.looked.add(key);
    const stored = recent((await this.service.db.transaction(this.team, (tx) => told.lastRead<Walked>(tx, repo, STORED.walk, now)))?.data);
    if (!stored) return undefined;
    const walking = { ...stored, stored: stored.pulls.length, storedMs: now };
    // Another call may have read its own meanwhile.
    return recent(walks.last(key, now, LIST_SHOWN_MS)?.value) ?? walks.put(key, { value: walking }, now).value;
  }

  private keep(key: string, repo: string, walked: Walked, was: Walking | undefined): void {
    const { walks } = kept(this.service);
    const now = this.service.clock.now();
    const due = !was || walked.pulls.length >= was.stored * WALK_GROWN || (walked.next === undefined && was.next !== undefined) || now - was.storedMs >= LIST_OWN_MS;
    walks.put(key, { value: { ...walked, ...(due ? { stored: walked.pulls.length, storedMs: now } : { stored: was.stored, storedMs: was.storedMs }) } }, now);
    // One too big for an instance to keep is too big to store.
    if (due && walks.entries.has(key)) void forCaller(() => this.reads.store(repo, (tx) => told.keep(tx, repo.toLowerCase(), STORED.walk, walked.sinceMs, walked)));
  }
}

/** Those of `kept`, read earlier, that come after what was read of GitHub's list as it is now, `so` and then `page`; none when PRs between the two may not have been read. */
function below(so: readonly GhPull[], page: GhPage, kept: readonly GhPull[]): GhPull[] {
  const last = page.pulls.at(-1);
  if (page.next === undefined || !last || isoMsOf(kept[0]!) <= isoMsOf(last)) return [];
  const shown = new Set([...so, ...page.pulls].map((p) => p.number));
  return kept.filter((p) => !shown.has(p.number) && isoMsOf(p) <= isoMsOf(last));
}
const on = (next: string | undefined) => (next === undefined ? {} : { next });
const isoMsOf = (p: GhPull) => Date.parse(p.updatedAt);

// --- fleetd's side of the join ---

/** The repos a project lands PRs on: those whose merge queue it owns, and those of its Changes. */
function projectRepos(trains: records.TrainRow[], project: ProjectRef, changes: Change[]): string[] {
  const owned = trains.filter((t) => t.projectRef.machineId === project.machineId && t.projectRef.projectId === project.projectId).map((t) => t.repo);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const repo of [...owned, ...changes.map((c) => c.repo)]) {
    const k = repo.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(repo);
    }
  }
  return out;
}

const parsed = <T>(text: string | null): T | undefined => {
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
};

/**
 * Each Change's council as the gate last kept it, read beside the review run it was assigned, in one statement however
 * many Changes (the hub's `fillCouncils`). `councilFor` says what of it stands for the Change's current head; a Change
 * whose council doesn't (none kept, an older head, a run not reported) has none, never one rebuilt from single verdicts.
 * Its lanes are the run's slots, in their order, each with its own recorded report (the gate's `reports`): a snapshot
 * kept without the gate's lanes lists them newest report first, and one kept while a failure paused the gate predates
 * a sibling's report. A report counts as progress on its lane, never as the decision, and while the gate waits on its
 * lead a clean one shows reported, not approved. Those reports are read in one more statement, by the PRs' keys (the
 * verdicts' index) and the run's slots.
 */
async function councilsOf(tx: Tx, changes: Change[]): Promise<Map<string, PrCouncil>> {
  const out = new Map<string, PrCouncil>();
  if (changes.length === 0) return out;
  const byId = new Map(changes.map((c) => [c.changeId, c]));
  const rows = await tx<{ change_id: string; snapshot: string; plan: string | null }[]>`
    select change_id, snapshot, plan from review_councils where change_id = any(${tx.array([...byId.keys()], "text")}) and snapshot is not null`;
  const kept: { change: Change; snapshot: PrCouncil; run: Run | undefined }[] = [];
  const tasks = new Set<string>();
  const prs = new Set<string>();
  for (const r of rows) {
    const change = byId.get(r.change_id);
    const snapshot = parsed<PrCouncil>(r.snapshot);
    if (!change || !snapshot) continue;
    const run = parsed<Run>(r.plan);
    if (run) dispatchPlan(run);
    kept.push({ change, snapshot, run });
    for (const slot of run?.slots ?? []) {
      if (slot.taskId && !slot.failure) {
        tasks.add(slot.taskId);
        prs.add(prKey(change.prUrl));
      }
    }
  }
  const [found, names] = await together(
    (async () => (tasks.size === 0 ? [] : await tx<{ task_id: string; n: string; sha: string; data: Verdict }[]>`
      select task_id, n, sha, data from review_verdicts
      where pr_key = any(${tx.array([...prs], "text")}) and task_id = any(${tx.array([...tasks], "text")}) order by n`))(),
    endpointNames(tx, kept.flatMap(({ run }) => run?.slots?.map((slot) => slot.model) ?? [])),
  );
  const recorded = new Map<string, { n: number; sha: string; blocking: boolean }[]>();
  for (const r of found) {
    const list = recorded.get(r.task_id) ?? [];
    list.push({ n: Number(r.n), sha: r.sha, blocking: blocks(r.data) });
    recorded.set(r.task_id, list);
  }
  for (const { change, snapshot, run } of kept) {
    const late = new Map<string, { sha: string; blocking: boolean }>();
    for (const slot of run?.slots ?? []) {
      const last = slot.taskId && !slot.failure && !slot.reportId ? recorded.get(slot.taskId)?.at(-1) : undefined;
      if (last) late.set(slot.taskId!, last);
    }
    const council = join.councilFor(change, inSlotOrder(change, snapshot, run, recorded, names), run, late);
    if (council !== undefined) out.set(change.changeId, council);
  }
  return out;
}

/** A review report's lane, as the gate reads it: blocked by a blocking finding in scope, or an earlier finding left open. */
function blocks(v: Verdict & { findings?: { severity?: string; outOfScope?: boolean }[] }): boolean {
  if (!Array.isArray(v.findings)) return requestsChanges(v);
  return v.findings.some((f) => f?.severity === "blocking" && !f.outOfScope) || (Array.isArray(v.resolved) && v.resolved.some((a) => a?.status === "open"));
}

/**
 * The snapshot with one lane per slot of the run, in the slot's order: the model it was assigned, and the verdict of
 * the report the gate recorded for it (`reportId`), on the run's head. A slot not yet reported keeps the snapshot's
 * verdict, which `councilFor` replaces. A snapshot with another number of lanes than slots, or a run that isn't the
 * current head's or names no model, stays as it was kept.
 */
function inSlotOrder(change: Change, snapshot: PrCouncil, run: Run | undefined, recorded: ReadonlyMap<string, { n: number; sha: string; blocking: boolean }[]>, names: ReadonlyMap<string, string>): PrCouncil {
  const slots = run?.slots;
  if (!run || !slots || slots.length === 0 || slots.length !== snapshot.lanes.length) return snapshot;
  if (run.headSha !== change.headSha || run.patchId !== change.patchId || slots.some((s) => typeof s.model !== "string" || s.model === "")) return snapshot;
  const lanes = slots.map((slot, i) => {
    const report = slot.taskId && slot.reportId ? recorded.get(slot.taskId)?.find((r) => r.n === slot.reportId) : undefined;
    const verdict: PrCouncil["lanes"][number]["verdict"] = !slot.reportId
      ? snapshot.lanes[i]!.verdict
      : report?.sha !== run.headSha
        ? "reviewing"
        : report.blocking
          ? "blocked"
          : run.pending
            ? "reported"
            : "approved";
    return { company: names.get(companyOf(slot.model)) ?? companyDisplay(companyOf(slot.model)), model: shortName(slot.model), verdict };
  });
  return { ...snapshot, lanes };
}

async function prTasks(tx: Tx, caller: Caller, project: ProjectRef) {
  requireRole(caller, "read", project.machineId);
  const page = lanePage(tx, "prs");
  const rows = await tx<LaneRow[]>`
    select ${page.columns} from (
      select n, ${page.version}, state, data from tasks where machine_id = ${project.machineId} and project_id = ${project.projectId}
      order by n desc limit ${PROJECT_TASKS + 1}
    ) t order by t.n desc`;
  return rows.map(page.task).filter((task) => allows(caller, "read", task.projectRef.machineId)).slice(0, PROJECT_TASKS);
}

/** The context the rows are joined in: the project's `tasks`, how many wait in each repo's line, and what holds each Change in review; and those lines. */
async function rowCtx(tx: Tx, caller: Caller, tasks: Awaited<ReturnType<typeof prTasks>>, repos: string[], changes: Change[]): Promise<{ ctx: join.RowCtx; lines: Awaited<ReturnType<typeof records.lines>> }> {
  const reading = councilsOf(tx, changes);
  // Only who may merge a PR is offered to (`PrQueue.canMerge`).
  const theirs = changes.filter((c) => mayMerge(caller, c.projectRef));
  const [lines, councils, held, ready] = await together(records.lines(tx, repos), reading, holds(tx, changes, reading), records.mergeReady(tx, theirs));
  const ctx = join.rowCtx(tasks);
  for (const [repo, line] of lines) ctx.queues.set(repo, line.length);
  for (const [id, council] of councils) ctx.councils.set(id, council);
  for (const [id, hold] of held) ctx.holds.set(id, hold);
  ctx.mergeReady = ready;
  return { ctx, lines };
}

/** The project whose PRs `repo` holds, refused unless the key may read it. */
async function owner(tx: Tx, caller: Caller, repo: string): Promise<ProjectRef> {
  const project = (await records.train(tx, repo))?.projectRef ?? (await records.list(tx, { repo, limit: 1 }))[0]?.projectRef;
  if (!project) throw new ToolError("not_found", `No bot of this fleet lands PRs on ${repo}.`, "pr_list shows a bot's PRs.");
  requireRole(caller, "read", project.machineId);
  return project;
}

type Landing = Pick<Change, "changeId" | "repo" | "prNumber" | "headSha" | "updatedAt">;

/**
 * Changes of one PR, newest first, with their queue positions.
 * Only what the asker sees: the page of a pull request shows its Changes to the bot's people.
 */
async function prChanges(tx: Tx, repo: string, number: number): Promise<Change[]> {
  const rows = await tx<{ data: Change }[]>`
    select data from changes where repo = ${repo.toLowerCase()} and pr_number = ${number} order by n desc limit ${PROJECT_CHANGES}`;
  return records.positioned(tx, rows.map((r) => r.data));
}

/**
 * What the team's train landed of a page of GitHub's PRs, by repo, number and the head GitHub shows: a batch the train
 * closed on GitHub shows merged however long ago it landed, past the project's newest Changes, and whichever of the
 * team's bots landed it (a train handed to another bot). Only that evidence, nothing of another bot's work. One
 * statement per page of PRs, newest first.
 * Only what the asker sees: what a hidden bot landed shows as GitHub has it.
 */
async function landings(call: Outside, pulls: [string, { number: number; headRefOid: string }][]): Promise<Landing[]> {
  const keyed = pulls.filter(([, p]) => p.number > 0 && p.headRefOid !== "");
  if (keyed.length === 0) return [];
  return call.service.db.one(call.team, (tx) => tx<Landing[]>`
    select c.data #>> '{changeId}' as "changeId", c.data #>> '{repo}' as repo, c.pr_number::int as "prNumber",
      c.data #>> '{headSha}' as "headSha", c.data #>> '{updatedAt}' as "updatedAt"
    from changes c
    join unnest(${tx.array(keyed.map(([repo]) => repo.toLowerCase()), "text")}::text[], ${tx.array(keyed.map(([, p]) => p.number), "int8")}::bigint[],
      ${tx.array(keyed.map(([, p]) => p.headRefOid), "text")}::text[]) as p(repo, pr_number, head)
      on c.repo = p.repo and c.pr_number = p.pr_number and c.data #>> '{headSha}' = p.head
    where c.state = 'merged'
    order by c.n desc`);
}

/** The PR's moves through the merge queue, newest first, from the `change.state` events of its Changes. */
async function history(tx: Tx, changeIds: string[]): Promise<PrQueueStep[]> {
  if (changeIds.length === 0) return [];
  const rows = await tx<{ data: { at?: unknown; data?: { from?: ChangeState; to?: ChangeState } } }[]>`
    select data from events where type = 'change.state' and data #>> '{data,changeId}' = any(${tx.array(changeIds, "text")}) order by seq desc limit ${PR_HISTORY}`;
  const out: PrQueueStep[] = [];
  for (const { data: e } of rows) if (typeof e.at === "string" && e.data?.from && e.data.to) out.push({ at: e.at, from: e.data.from, to: e.data.to });
  out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return out.slice(0, PR_HISTORY);
}

/** A person's review on GitHub as a review entry; undefined for a pending (unsubmitted) one. */
function personReview(r: GhReview, head: string): PrReviewEntry | undefined {
  const verdict = ({ APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", COMMENTED: "commented", DISMISSED: "dismissed" } as const)[r.state.toUpperCase() as "APPROVED"];
  if (verdict === undefined) return undefined;
  const login = r.author ? clip(r.author.login, 100) : "";
  return { verdict, ...(login.trim() !== "" ? { login } : {}), text: clip(redact(r.body), 2000), current: r.commit?.oid === head, at: join.normalizeIso(r.submittedAt ?? "") };
}

const count = (n: number) => Math.max(n, 0);
/** An agent's report asks for changes: a blocking finding, or an earlier one it says is still open. */
const requestsChanges = (v: Verdict) => (Number(v.blocking) || 0) > 0 || (Array.isArray(v.resolved) && v.resolved.some((a) => a?.status === "open"));
const errorText = (error: string | undefined) => (error === undefined ? {} : { githubError: clip(error, 300) });
const unread = (repo: string, error: string | undefined) => new ToolError("failed", error ?? `${hostOf(repo).name} couldn't be read.`, "Try again in a minute.");
const sha = (head: string) => (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) ? { headSha: head } : {});

// --- the tools: each reads fleetd's side in a short transaction, then GitHub with none held ---

type Outside = Omit<Call, "tx">;
const inTeam = <T>(call: Outside, work: (tx: Tx) => Promise<T>) => call.service.db.transaction(call.team, work);

// Feed the regular join one page of local changes too. Its cursor puts open changes
// first, then orders by time, number and repository, newest first.
async function localPage(tx: Tx, repos: string[], after?: join.RowKey) {
  const ms = after && Date.parse(after[1]);
  const before = after && Number.isFinite(ms)
    ? tx`and (closed_ms is null, coalesce(closed_ms, created_ms), number, repo) < (${after[0]}, ${ms!}, ${after[2]}, ${after[3]})` : tx``;
  const rows = await tx<{
    repo: string; number: string; title: string; branch: string; draft: boolean; head: string | null;
    created_ms: string; closed_ms: string | null; merged: boolean; held: boolean; host_pr: string | null;
  }[]>`select repo, number, title, branch, draft, coalesce(landing_sha, tip) as head, created_ms, closed_ms,
      landed_sha is not null as merged, host_hold or 'hold' = any(labels) as held, host_pr
    from own_changes where repo = any(${tx.array(repos.map((r) => r.toLowerCase()), "text")}::text[]) ${before}
    order by (closed_ms is null) desc, coalesce(closed_ms, created_ms) desc, number desc, repo desc limit ${PR_LIST_MAX + 1}`;
  return rows.map((r) => {
    const ended = r.closed_ms === null ? undefined : isoMs(Number(r.closed_ms));
    const pull: GhPull = {
      number: Number(r.number), title: r.title, headRefName: r.branch, headRefOid: r.head ?? "", isDraft: r.draft,
      createdAt: isoMs(Number(r.created_ms)), updatedAt: ended ?? isoMs(Number(r.created_ms)),
      state: r.merged ? "MERGED" : ended ? "CLOSED" : "OPEN", statusCheckRollup: [],
      ...(ended && { closedAt: ended, ...(r.merged && { mergedAt: ended }) }),
    };
    return { repo: r.repo, pull, held: r.held, hostPr: Number(r.host_pr) };
  });
}

export async function prList(deps: Deps, call: Outside, input: { projectRef: ProjectRef; closedSince?: string; cursor?: string }): Promise<PrListOutput> {
  const project = input.projectRef;
  requireRole(call.caller, "read", project.machineId);
  const now = call.clock.now();
  // No closedSince: every PR, so later pages reach the oldest.
  const closedSince = input.closedSince === undefined ? "" : join.normalizeIso(input.closedSince);
  let after: join.RowKey | undefined;
  if (input.cursor !== undefined) {
    after = join.keyOfCursor(input.cursor);
    if (!after) throw new ToolError("invalid", "That cursor is not one pr_list gave.", "Pass a page's nextCursor as it came, or leave cursor out for the first page.");
  }
  const { changes, repos, ctx, local, drafts } = await inTeam(call, async (tx) => {
    const [exists, listed, trains, tasks] = await together(projectExists(tx, project), records.list(tx, { projectRef: project, limit: PROJECT_CHANGES }), records.trains(tx), prTasks(tx, call.caller, project));
    if (!exists) {
      throw new ToolError(
        "not_found",
        `No bot ${project.projectId} on ${project.machineId}.`,
        `Call project_get with machineId ${project.machineId} and no projectId.`,
        undefined,
        "It was removed, or its machine was: the list of bots has the ones that are left.",
      );
    }
    const repos = projectRepos(trains, project, listed);
    // `repos` has those of every Change, so `lines` places each.
    const { ctx, lines } = await rowCtx(tx, call.caller, tasks, repos, listed);
    const local = await localPage(tx, repos, after);
    const links = await tx<{ repo: string; host_pr: string }[]>`select repo, host_pr from own_changes
      where repo = any(${tx.array(repos.map((r) => r.toLowerCase()), "text")}::text[]) and host_pr is not null`;
    const drafts = new Set(links.map((r) => `${r.repo}#${r.host_pr}`));
    const shown = records.inPlace(listed, lines).filter((c) => !isOwn(c.prNumber) || local.some((r) => r.repo === c.repo.toLowerCase() && r.pull.number === c.prNumber));
    return { changes: shown, repos, ctx, local, drafts };
  });
  const heads = new Map<string, string>();
  const behind: Promise<boolean>[] | undefined = isUpFront() ? [] : undefined;
  const reads = new PrReads(deps, call.service, call.team, behind);
  const source = after ? new Walk(reads, call.service, call.team) : reads;
  const combined: PageReader = { page: async (repo, closed, cursor) => {
    const read = await source.page(repo, closed, cursor);
    if (!local.length && !drafts.size) return read;
    const key = repo.toLowerCase();
    const ours = cursor ? [] : local.filter((r) => r.repo === key && !!r.pull.closedAt === closed).map((r) => r.pull);
    const others = read.value?.pulls ?? [];
    return { ...read, value: { ...read.value, pulls: [...ours, ...others] } };
  } };
  const page = await listPage(combined, repos, changes, closedSince, ctx, after, (pulls) => {
    for (const [repo, pull] of pulls) heads.set(`${repo.toLowerCase()}#${pull.number}`, pull.headRefOid);
    return landings(call, pulls);
  }, undefined, drafts);
  for (const row of page.rows) {
    if (!isOwn(row.number)) continue;
    const stored = local.find((r) => r.repo === row.repo.toLowerCase() && r.pull.number === row.number);
    if (stored?.hostPr) row.hostPr = { number: stored.hostPr, url: prUrl(row.repo, stored.hostPr) };
    if (stored?.held && !stored.pull.closedAt) row.hold = { at: row.updatedAt };
  }
  if (heads.size && page.rows.some((row) => row.queue && ["reviewing", "needs_rebase", "ci_failed"].includes(row.queue.state))) {
    await inTeam(call, (tx) => shipping(tx, now, page.rows, heads));
  }
  if (behind?.length) tellListed(call, project, behind);
  const last = page.rows.at(-1);
  if (behind && last && page.more && page.error === undefined) readAhead(deps, call, project, after === undefined, join.rowKey(last), (reads, at) => listPage(reads, repos, changes, closedSince, ctx, at));
  return {
    prs: page.rows,
    ...(last && page.more ? { nextCursor: join.cursorOf(join.rowKey(last)) } : {}),
    ...errorText(page.error),
    at: isoMs(now),
    next: "pr_get with a row's repo and number reads it in full.",
    ...(page.more ? { truncated: true } : {}),
  };
}

/**
 * Reads what the pages after an answer need of GitHub, about a second a page of its, before a person goes on to them:
 * after the first page, which open apps read again and again, the next one, once in LIST_OWN_MS; for someone who goes
 * on down the list, PAGES_AHEAD of them, as pages are asked for faster than GitHub gives them.
 */
function readAhead(deps: Deps, call: Outside, project: ProjectRef, first: boolean, last: join.RowKey, next: (reads: PageReader, at: join.RowKey) => ReturnType<typeof listPage>): void {
  const { ahead } = kept(call.service);
  const key = JSON.stringify([call.team, project.machineId, project.projectId]);
  const now = call.service.clock.now();
  const was = ahead.last(key, now, LIST_OWN_MS)?.value;
  if (first && was) return;
  const so: Ahead = was ?? { asked: 0, read: 0, at: last, on: false };
  if (!first) so.asked++;
  ahead.put(key, { value: so }, now);
  if (so.on) return;
  so.on = true;
  void forCaller(async () => {
    try {
      while (so.read < (so.asked === 0 ? 1 : so.asked + PAGES_AHEAD)) {
        const page = await next(new Walk(new PrReads(deps, call.service, call.team), call.service, call.team), so.at);
        const end = page.rows.at(-1);
        if (page.error !== undefined || !page.more || !end) break;
        so.read++;
        so.at = join.rowKey(end);
      }
    } catch (error) {
      console.warn(`pr_list: the next pages weren't read ahead: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      so.on = false;
    }
  });
}

/**
 * Once the reads behind an answer are in, tells the team's apps when one of them brought something new: they read a
 * bot's PRs again on any `pr.` event of it, and find the new list kept.
 */
function tellListed(call: Outside, project: ProjectRef, behind: Promise<boolean>[]): void {
  void forCaller(async () => {
    try {
      if (!(await Promise.all(behind)).some(Boolean)) return;
      await inTeam(call, (tx) => append(tx, call.clock, { at: isoMs(call.clock.now()), type: "pr.listed", machineId: project.machineId, projectId: project.projectId, summary: "The pull requests on GitHub changed" }));
    } catch (error) {
      console.warn(`pr_list: the list read behind an answer wasn't told: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

// A merge on GitHub clears the prepared landing commit. The linked PR keeps the diff even when its tip is on main.
const mergedDraftOf = (row?: own.OwnChange) => row?.landedSha && !row.landing ? row.hostPr : undefined;

function ownDetail(row: own.OwnChange, latest?: Change): Read<GhDetail & { held?: boolean }> {
  const closed = row.closedMs !== undefined ? isoMs(row.closedMs) : undefined;
  const merged = row.landedSha !== undefined;
  return { value: {
    pull: {
      number: row.number, title: row.title, isDraft: row.draft, headRefName: row.branch,
      headRefOid: row.landing?.sha ?? row.tip ?? latest?.headSha ?? "",
      state: merged ? "MERGED" : closed ? "CLOSED" : "OPEN",
      createdAt: isoMs(row.createdMs), updatedAt: closed ?? latest?.updatedAt ?? isoMs(row.createdMs),
      ...(closed && { closedAt: closed, ...(merged && { mergedAt: closed }) }), statusCheckRollup: [],
    },
    body: row.body, baseRefName: row.base, additions: 0, deletions: 0, changedFiles: 0, reviews: [],
    held: !closed && (row.hostHold || row.labels.includes("hold")), ...(row.landedSha && { mergeCommit: { oid: row.landedSha } }),
  } };
}

export async function prGet(
  deps: Deps,
  call: Outside,
  input: { repo: string; number: number; threads?: boolean },
  threadsBackend: ChangeThreads = defaultThreads(deps),
): Promise<PrGetOutput> {
  const { repo } = input;
  const { project, changes, local, version, number } = await inTeam(call, async (tx) => {
    const project = await owner(tx, call.caller, repo);
    const number = await own.canonical(tx, repo, input.number);
    const changes = await prChanges(tx, repo, number);
    const local = isOwn(number) ? await own.get(tx, repo, number) : undefined;
    // An action on another instance also invalidates the cached label or open state.
    const [last] = local ? [] : await tx<{ seq: string }[]>`select seq from change_history where repo = ${repo.toLowerCase()} and number = ${number} order by seq desc limit 1`;
    return { project, changes, local, version: last?.seq, number };
  });
  const read: Read<GhDetail & { held?: boolean }> = local ? ownDetail(local, changes[0]) : isOwn(number) ? {} :
    await new PrReads(deps, call.service, call.team).detail(repo, number, version);
  const detail = read.value;
  let fileCounts: { additions: number; deletions: number; changedFiles: number } | undefined;
  const mergedDraft = mergedDraftOf(local);
  if (local && detail && !mergedDraft) {
    const files = await new PrReads(deps, call.service, call.team).comparison(local);
    if (files.value && files.value.length < COMPARE_LIMIT) {
      fileCounts = {
        additions: files.value.reduce((sum, f) => sum + f.additions, 0),
        deletions: files.value.reduce((sum, f) => sum + f.deletions, 0),
        changedFiles: files.value.length,
      };
    }
    read.error ??= files.error;
  }
  if (local?.hostPr && detail) {
    const linked = await new PrReads(deps, call.service, call.team).detail(repo, local.hostPr, local.landedSha);
    if (linked.value) {
      if (mergedDraft) {
        const { additions, deletions, changedFiles } = linked.value;
        fileCounts = { additions, deletions, changedFiles };
      }
      detail.reviews = linked.value.reviews;
      detail.pull.reviewDecision = linked.value.pull.reviewDecision;
    }
    read.error ??= linked.error;
  }
  if (!detail && changes.length === 0) throw new ToolError("not_found", `${repo}#${number}: ${read.error ?? `${hostOf(repo).name} has no such PR.`}`, "pr_list shows the bot's PRs.");
  let loadedThreads: ChangeThread[] | undefined;
  let threadsError: string | undefined;
  if (input.threads === true && (isOwn(number) || onGithub(repo))) {
    try {
      loadedThreads = await listThreads(threadsBackend, call.service, call.team, repo, number);
      if (local?.hostPr) {
        loadedThreads.push(...await listThreads(threadsBackend, call.service, call.team, repo, local.hostPr));
        loadedThreads.sort((a, b) => a.comments[0]!.at.localeCompare(b.comments[0]!.at));
      }
    } catch (error) {
      threadsError = error instanceof Error ? error.message : `${hostOf(repo).name} couldn't read threads.`;
    }
  }
  // The landing of the head GitHub shows stands over a newer refusal of the same revision; a later push has none.
  const change = join.changeFor(detail?.pull, changes);
  const head = detail?.pull.headRefOid ?? change?.headSha ?? "";
  const { pr, reviews, steps, assignment, record, can } = await inTeam(call, async (tx) => {
    const { ctx } = await rowCtx(tx, call.caller, await prTasks(tx, call.caller, project), [repo], change ? [change] : []);
    const pr = join.row(repo, detail?.pull, change, ctx);
    if (!pr) throw new ToolError("failed", `${repo}#${number} could not be read.`);
    if (local?.hostPr) pr.hostPr = { number: local.hostPr, url: prUrl(repo, local.hostPr) };
    if (change) requireRole(call.caller, "read", change.projectRef.machineId);
    // GitHub may have listed the draft only after the first cleanup ran. Linking it refreshes the page.
    if (local?.landedSha && local.hostMarker && !local.hostPr) await jobNow(tx, CLOSE_DRAFT, { repo: local.repo, number });
    if (detail) await shipping(tx, call.clock.now(), [pr], new Map([[`${repo.toLowerCase()}#${number}`, head]]));
    // The council's one verdict, when the PR has one, stands for the agents' reviews; people's stay. Without one, each
    // agent's report is shown as it is: one reviewer's clean report is no approval of the PR (`commented`), and one
    // with a blocking finding, or an earlier one it says is still open, asks for changes.
    const record = await recordOf(tx, pr, detail?.baseRefName ?? "", head, detail?.held, local ? change : undefined);
    const can = await actions(tx, call.caller, project, pr, change, !!threadsBackend.own, detail?.body);
    const agents = await verdicts(tx, pr.url);
    const reviews: PrReviewEntry[] = agents.map((v) => {
      const current = change && change.headSha === head ? join.isCurrent(change, v.taskId, v.sha) : v.sha === head;
      const reviewer = ctx.tasksById.get(v.taskId);
      const agent = reviewer ? join.agentOf(reviewer, join.roleOf(reviewer)) : { taskId: v.taskId };
      record.reviewers.push({ who: { agent }, ...(reviewer?.model && { model: reviewer.model }),
        at: v.at, headSha: v.sha, verdict: requestsChanges(v.verdict) ? "changes_requested" : "commented" });
      return {
        verdict: requestsChanges(v.verdict) ? "changes_requested" : "commented",
        ...(reviewer ? { agent: join.agentOf(reviewer, join.roleOf(reviewer)) } : {}),
        blocking: count(Number(v.verdict.blocking) || 0),
        nonBlocking: count(Number(v.verdict.nonBlocking) || 0),
        text: clip(redact(v.verdict.summary), 2000),
        current,
        at: v.at,
      };
    });
    const assignment = call.service.registry.tools.has(REVIEW_AMEND) && change && detail?.pull.state.toUpperCase() === "OPEN" && !detail.pull.isDraft && head === change.headSha
      ? await reviewAssignment(tx, call, change) : undefined;
    return { pr, reviews: pr.council ? [] : reviews, record, can, assignment, steps: await history(tx, changes.map((c) => c.changeId)) };
  });
  if (detail) {
    for (const r of detail.reviews) {
      const entry = personReview(r, local?.tip ?? head);
      if (!entry) continue;
      reviews.push(entry);
      if (r.commit?.oid) record.reviewers.push({ who: entry.login ? { login: entry.login } : {}, at: entry.at, headSha: r.commit.oid, verdict: entry.verdict });
    }
  }
  reviews.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  if (local && detail) {
    detail.pull.statusCheckRollup = record.checks.map(({ name, result, url, at }) => ({
      name, conclusion: result, detailsUrl: url, completedAt: at,
      // Neutral blocks a direct landing. Keep the actual conclusion alongside the failed status.
      ...(result === "neutral" ? { state: "FAILURE" } : {
        status: ["queued", "pending", "requested", "waiting", "in_progress"].includes(result) ? "queued" : "completed",
      }),
    }));
    pr.checks = join.checksSummary(detail.pull.statusCheckRollup);
  }
  const checks = detail ? detail.pull.statusCheckRollup.map(join.check).filter((c) => c !== undefined).slice(0, 60) : [];
  record.reviewers.sort((a, b) => a.at.localeCompare(b.at));
  if (!local && ((!record.landed && checks.length) || !record.checks.length)) record.checks = checks.map((c) => ({
    name: c.name, sha: head, result: c.conclusion ?? c.state, ...(c.url && { url: c.url }), ...(c.completedAt && { at: c.completedAt }),
  }));
  // The train's own record of the commit it landed comes first: GitHub's can be stale or absent for a batch it closed.
  const mergeSha = (change?.state === "merged" ? change.mergedSha : undefined) ?? detail?.mergeCommit?.oid ?? change?.mergedSha;
  // Only GitHub documents pages of their own for these.
  const url = pr.hostPr?.url ?? pr.url;
  const tabs = onGithub(repo) && (!local || local.hostPr) ? { files: `${url}/files`, checks: `${url}/checks` } : { files: pr.url, checks: pr.url };
  return {
    pr, can, record,
    body: clip(redact(detail?.body ?? ""), 8000),
    ...(detail && detail.baseRefName !== "" ? { baseBranch: detail.baseRefName } : {}),
    ...sha(head),
    ...fileCounts,
    ...(detail && !local ? { additions: count(detail.additions), deletions: count(detail.deletions), changedFiles: count(detail.changedFiles) } : {}),
    checks,
    reviews: reviews.slice(0, 30),
    history: steps,
    ...(loadedThreads !== undefined ? { threads: loadedThreads } : {}),
    ...(assignment ? { reviewAssignment: assignment } : {}),
    links: { ...tabs, pr: pr.url, ...(mergeSha ? { mergeCommit: commitUrl(repo, mergeSha) } : {}) },
    ...errorText(read.error ?? threadsError),
    next: "pr_files lists its changed files; pr_diff pages one file's diff.",
  };
}

/** The PR's head and changed-file count from its detail, or why GitHub couldn't say. */
async function headOf(reads: PrReads, repo: string, number: number, version?: string): Promise<{ head: string; files: number }> {
  const read = await reads.detail(repo, number, version);
  const d = read.value;
  if (d && d.pull.headRefOid !== "") return { head: d.pull.headRefOid, files: Math.max(d.changedFiles, 0) };
  throw new ToolError("failed", read.error ?? `${hostOf(repo).name} has no files for ${repo}#${number}.`, "Try again in a minute; pr_get shows what fleetd records meanwhile.");
}

// GitHub caps a comparison at 300 files. A full answer at the cap may be partial.
const COMPARE_LIMIT = 300;

async function filesOf(deps: Deps, call: Outside, repo: string, input: number) {
  const { number, local } = await inTeam(call, async (tx) => {
    await owner(tx, call.caller, repo);
    const number = await own.canonical(tx, repo, input);
    const change = await records.latestFor(tx, repo, number);
    if (change) requireRole(call.caller, "read", change.projectRef.machineId);
    return { number, local: isOwn(number) ? await own.get(tx, repo, number) : undefined };
  });
  const reads = new PrReads(deps, call.service, call.team);
  const host = mergedDraftOf(local) ?? number;
  if (!isOwn(host)) {
    const { head, files } = await headOf(reads, repo, host, local?.landedSha);
    return { head, total: files, page: (i: number) => reads.files(repo, host, head, i), truncated: false };
  }
  if (!local) throw new ToolError("not_found", `No change ${changeLabel(number)} in ${repo}.`);
  const result = await reads.comparison(local);
  if (!result.value) throw unread(repo, result.error);
  const files = result.value;
  return {
    head: local.landing?.sha ?? local.tip!, total: files.length, truncated: files.length >= COMPARE_LIMIT,
    page: async (i: number): Promise<Read<GhFile[]>> => ({ value: files.slice(i * PR_FILES_PAGE, (i + 1) * PR_FILES_PAGE) }),
  };
}

export async function prFiles(deps: Deps, call: Outside, input: { repo: string; number: number; offset?: number }): Promise<PrFilesOutput> {
  const { repo, number } = input;
  const offset = input.offset ?? 0;
  const { head, total, page: readPage, truncated } = await filesOf(deps, call, repo, number);
  const page = Math.floor(offset / PR_FILES_PAGE);
  const read = await readPage(page);
  if (!read.value) throw unread(repo, read.error);
  const next = (page + 1) * PR_FILES_PAGE;
  return {
    files: read.value.map(join.file).filter((f) => f !== undefined),
    total: count(total),
    ...(truncated && { truncated }),
    ...(next < total && read.value.length === PR_FILES_PAGE ? { nextOffset: next } : {}),
    ...sha(head),
  };
}

export async function prDiff(deps: Deps, call: Outside, input: { repo: string; number: number; path: string; offset?: number; limit?: number }): Promise<PrDiffOutput> {
  const { repo, number, path } = input;
  const limit = input.limit ?? 200;
  const { head, total: totalFiles, page: readPage, truncated } = await filesOf(deps, call, repo, number);
  const pages = Math.max(Math.ceil(totalFiles / PR_FILES_PAGE), 1);
  let found: GhFile | undefined;
  for (let page = 0; page < pages; page++) {
    const read = await readPage(page);
    if (!read.value) throw unread(repo, read.error);
    found = read.value.find((f) => f.filename === path);
    if (found || read.value.length < PR_FILES_PAGE) break;
  }
  if (!found && truncated) throw new ToolError("failed", "GitHub only listed the first 300 files of this change.");
  if (!found) throw new ToolError("not_found", `${repo}${changeLabel(number)} doesn't change ${path}.`, "pr_files lists the files it changes.");
  const lines = found.patch != null ? join.diffLines(found.patch) : [];
  const total = lines.length;
  const offset = Math.min(input.offset ?? 0, total);
  const shown = lines.slice(offset, offset + limit);
  const end = offset + shown.length;
  return { lines: shown, total: count(total), ...(end < total ? { nextOffset: end } : {}), ...(found.patch == null ? { noDiff: true } : {}), ...sha(head) };
}
