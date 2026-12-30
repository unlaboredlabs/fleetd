// Every call this service makes to GitHub, over HTTP: the hub's `gh` and its fetches (hub/github_app, hub/prs) in
// one place, with no `gh` to run. Timeouts, retries and GitHub's rate limits are handled here
// and nowhere else; whatever stands on it (the App, people's connections, the PR views, the merge train) calls
// `rest`, `graphql` or `oauth` and gets GitHub's answer or a `GithubError` in the hub's words.
//
// A token only ever travels in a request's header: no error, log line or answer carries one.
//
// GitHub's rate limit is the installation's, shared by everything that calls as it: every team's train, its CI
// waits, its PR views, and its agents' own `gh` (their tokens are the installation's too). So a read GitHub answered
// with an ETag is kept (`Conditional`, per instance) and asked again with `if-none-match`: a 304 doesn't count against
// the limit, and an unchanged PR, its checks or its runs, read every minute, cost nothing. Each team's calls are
// counted by what they asked (`Tally`), and said in one log line an hour, and at once when GitHub says the limit is
// spent, so whatever spends it is named. A refusal for the rate limit carries when to ask again (`retryAtMs`): the
// callers that can wait (the train, the jobs) wait until then rather than fail.
import { HOSTS, isGitHubRepo } from "fleetd/shared/git_host";
import { createHash } from "node:crypto";
import type { Clock } from "fleetd/shared/clock";
import { step } from "fleetd/shared/timing";

/** Where GitHub answers: its API, and its web side (the manifest page, OAuth). Tests point both at a stand-in. */
export type Endpoints = { readonly api: string; readonly web: string };
export const GITHUB: Endpoints = { api: `https://api.${HOSTS.github.key}`, web: `https://${HOSTS.github.key}` };

/** Each call to GitHub. */
const TIMEOUT_MS = 30_000;
/** Tries of a call that only reads, when GitHub doesn't answer or answers 5xx. */
const TRIES = 3;
/** Waits between those tries. */
const BACKOFF_MS = [500, 2_000];
/** The most of one answer read: a PR's diff or files page past it is refused, not held whole in memory. */
export const BODY_MAX_BYTES = 32 * 1024 * 1024;
/** A rate limit that lifts within this long is waited out, once; a longer one is the call's failure. */
const WAIT_LIMIT_MS = 10_000;
/** The reads kept for conditional requests per instance: how many, their bytes in all, and the largest one kept. */
const KEPT_MAX = 4_000;
const KEPT_BYTES = 64 * 1024 * 1024;
const KEPT_ONE_MAX = 1024 * 1024;
/** How often each team's calls are said in the log. */
const TALLY_MS = 60 * 60_000;
/** The callers named in a tally's line, most calls first. */
const TALLY_SHOWN = 12;

/** Thrown with GitHub's reason; its message is what the tools say. `status` is GitHub's, absent when it didn't answer. */
export class GithubError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** GitHub's OAuth error code, or `graphql_refused` for an explicit GraphQL error in a successful HTTP response. */
    readonly code?: string,
    /** A refusal for GitHub's rate limit: when it lifts (ms since the epoch), to ask again then. */
    readonly retryAtMs?: number,
  ) {
    super(message);
  }
}

/** When GitHub's rate limit that refused `error` lifts (ms since the epoch); undefined for any other error. */
export const rateLimitedUntil = (error: unknown): number | undefined => (error instanceof GithubError ? error.retryAtMs : undefined);

/** Whether a failure was GitHub not answering (unreachable, or a 5xx), not refusing. */
export const unanswered = (error: unknown): boolean => error instanceof GithubError && (error.status === undefined || error.status >= 500);

/** How a call proves who it is: a bearer token (the App's JWT, an installation's or a person's), or the App's client. */
export type Auth = { readonly bearer: string } | { readonly basic: readonly [id: string, secret: string] };

export type Call = {
  readonly auth?: Auth;
  /** Sent as JSON. */
  readonly body?: unknown;
  /** A call that changes nothing, so it may be tried again: GET, and GraphQL queries. */
  readonly reads?: boolean;
};

/** Whether `url` is on GitHub's API itself: the same origin, under the same path. */
function sameApi(url: string, api: string): boolean {
  try {
    const u = new URL(url);
    const a = new URL(api);
    return u.origin === a.origin && u.pathname.startsWith(a.pathname.replace(/\/$/, ""));
  } catch {
    return false;
  }
}

/** GitHub's own words for a refusal: its `message`, else the status. */
function said(status: number, body: unknown): string {
  const message = (body as { message?: unknown } | null)?.message;
  return typeof message === "string" && message !== "" ? message : `HTTP ${status}`;
}

/**
 * How long a refusal says to wait before asking again, when it is a rate limit: `retry-after` (the secondary
 * limits), the reset time of a spent primary limit, or a minute where only its words name a limit (GitHub's advice for
 * a secondary limit with no `retry-after`). Undefined for any other refusal.
 */
export function rateLimited(status: number, headers: Headers, nowMs: number, body: unknown): number | undefined {
  if (status !== 403 && status !== 429) return undefined;
  const after = Number(headers.get("retry-after"));
  if (headers.has("retry-after") && Number.isFinite(after)) return Math.max(after, 0) * 1000;
  if (headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(headers.get("x-ratelimit-reset"));
    return Number.isFinite(reset) ? Math.max(reset * 1000 - nowMs, 0) : 60_000;
  }
  return status === 429 || /rate limit/i.test(said(status, body)) ? 60_000 : undefined;
}

/** A read GitHub answered with an ETag: what it said, to answer again when GitHub says it hasn't changed (304). */
type Kept = { etag: string; status: number; headers: [string, string][]; raw: string; bytes: number };

/**
 * The reads kept for conditional requests, least recently used dropped first. Keyed by the token too (a hash of it,
 * never the token), as GitHub's answers vary by who asks: one caller is never answered what another was.
 */
export class Conditional {
  private readonly kept = new Map<string, Kept>();
  private bytes = 0;

  constructor(
    private readonly max = KEPT_MAX,
    private readonly maxBytes = KEPT_BYTES,
  ) {}

  get(key: string): Kept | undefined {
    const kept = this.kept.get(key);
    if (kept) {
      this.kept.delete(key);
      this.kept.set(key, kept);
    }
    return kept;
  }

  set(key: string, kept: Kept): void {
    this.drop(key);
    if (kept.bytes > KEPT_ONE_MAX) return;
    this.kept.set(key, kept);
    this.bytes += kept.bytes;
    for (const [oldest] of this.kept) {
      if (this.kept.size <= this.max && this.bytes <= this.maxBytes) break;
      this.drop(oldest);
    }
  }

  drop(key: string): void {
    const kept = this.kept.get(key);
    if (!kept) return;
    this.kept.delete(key);
    this.bytes -= kept.bytes;
  }

  get size(): number {
    return this.kept.size;
  }
}

/** The instance's reads kept for conditional requests: every client's unless it is given its own (tests). */
const KEPT = new Conditional();

/** What a request asked, as a tally counts it: its method and path with the repo, numbers, shas and query values out. */
export function askedOf(method: string, url: string): string {
  let path = url;
  let query = "";
  try {
    const u = new URL(url);
    path = u.pathname;
    query = [...u.searchParams.keys()].filter((k) => k !== "per_page" && k !== "page").join("&");
  } catch {}
  path = path
    .replace(/^\/repos\/[^/]+\/[^/]+/, "/repos/:repo")
    .replace(/\/[0-9a-f]{40}(?=\/|$)/gi, "/:sha")
    .replace(/\/\d+(?=\/|$)/g, "/:n")
    .replace(/(\/(?:compare|git\/ref\/heads|git\/refs\/heads|branches|rules\/branches|contents|labels))\/.*$/, "$1/…");
  return `${method} ${path}${query ? `?${query}` : ""}`;
}

/** Each team's calls since its tally began: by what they asked, those GitHub counted and those answered 304. */
type TeamTally = { sinceMs: number; asked: Map<string, { counted: number; free: number }>; least?: number; limit?: number; spentUntilMs?: number };

/** Counts each team's calls to GitHub, and says them in the log every TALLY_MS, and when GitHub's limit is spent. */
export class Tally {
  private readonly teams = new Map<string, TeamTally>();

  constructor(private readonly log: (line: string) => void = (line) => console.info(line)) {}

  /** Counts one answer: `free` when GitHub answered 304, which its rate limit doesn't count. */
  count(team: string, asked: string, free: boolean, headers: Headers | undefined, nowMs: number): void {
    const t = this.of(team, nowMs);
    const one = t.asked.get(asked) ?? { counted: 0, free: 0 };
    if (free) one.free++;
    else one.counted++;
    t.asked.set(asked, one);
    const left = Number(headers?.get("x-ratelimit-remaining") ?? Number.NaN);
    const limit = Number(headers?.get("x-ratelimit-limit") ?? Number.NaN);
    if (Number.isFinite(left) && (t.least === undefined || left < t.least)) t.least = left;
    if (Number.isFinite(limit)) t.limit = limit;
  }

  /** GitHub said the limit is spent until `untilMs`: the team's calls so far are said at once, once per spell. */
  spent(team: string, untilMs: number, nowMs: number): void {
    const t = this.of(team, nowMs);
    if (t.spentUntilMs !== undefined && t.spentUntilMs >= untilMs - 1000) return;
    t.spentUntilMs = untilMs;
    this.log(`${this.lineOf(team, t, nowMs)}; GitHub's rate limit is spent until ${new Date(untilMs).toISOString()}`);
  }

  /** The team's tally as one line: what it asked most, counted and 304s. */
  private lineOf(team: string, t: TeamTally, nowMs: number): string {
    let counted = 0;
    let free = 0;
    for (const one of t.asked.values()) {
      counted += one.counted;
      free += one.free;
    }
    const top = [...t.asked.entries()]
      .sort((x, y) => y[1].counted - x[1].counted || y[1].free - x[1].free)
      .slice(0, TALLY_SHOWN)
      .map(([asked, one]) => `${asked} ${one.counted}${one.free > 0 ? ` (+${one.free} 304)` : ""}`);
    const left = t.least === undefined ? "" : `, ${t.least}${t.limit === undefined ? "" : ` of ${t.limit}`} left at the least`;
    return `github: team ${team}: ${counted} calls GitHub counted and ${free} answered 304 in ${Math.round((nowMs - t.sinceMs) / 60_000)} min${left}: ${top.join(", ")}`;
  }

  private of(team: string, nowMs: number): TeamTally {
    let t = this.teams.get(team);
    if (t && nowMs - t.sinceMs >= TALLY_MS) {
      if (t.asked.size > 0) this.log(this.lineOf(team, t, nowMs));
      t = undefined;
    }
    if (!t) {
      t = { sinceMs: nowMs, asked: new Map() };
      this.teams.set(team, t);
    }
    return t;
  }
}

/** The instance's tally of every team's calls. */
const TALLY = new Tally();
/** What a client for no team (the App's own calls, a person's sign-in) is tallied under. */
export const NO_TEAM = "(no team)";

export type ClientOptions = {
  readonly clock: Clock;
  /** Waits between tries; tests make it instant. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
  /** BODY_MAX_BYTES, smaller in tests. */
  readonly maxBodyBytes?: number;
  /** Told of each call's end: GitHub answered it, or why it didn't (down, a 5xx, a rate limit). Never awaited. */
  readonly observe?: (answered: boolean, why?: string) => void;
  /** The team the calls are for: its calls are counted in the instance's tally under it, NO_TEAM's when absent. */
  readonly team?: string;
  /** The reads kept for conditional requests: the instance's unless given (tests). */
  readonly kept?: Conditional;
  /** The tally the team's calls are counted in: the instance's unless given (tests). */
  readonly tally?: Tally;
};

/** One GitHub for the service: stateless, so one per instance or per call is the same. */
export class Github {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;

  constructor(
    readonly endpoints: Endpoints,
    private readonly options: ClientOptions,
  ) {
    this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  }

  private headers(call: Call, accept: string): Record<string, string> {
    const headers: Record<string, string> = { accept, "x-github-api-version": "2022-11-28", "user-agent": "fleetd" };
    if (call.auth && "bearer" in call.auth) headers.authorization = `Bearer ${call.auth.bearer}`;
    if (call.auth && "basic" in call.auth) headers.authorization = `Basic ${Buffer.from(call.auth.basic.join(":")).toString("base64")}`;
    if (call.body !== undefined) headers["content-type"] = "application/json";
    return headers;
  }

  /** The answer's text, read up to the cap: past it the read stops and the call fails. */
  private async read(answer: Response): Promise<string> {
    const max = this.options.maxBodyBytes ?? BODY_MAX_BYTES;
    const over = () => new GithubError(`GitHub's answer is over ${Math.round(max / 1024 / 1024)} MiB: fleetd doesn't read it whole`, answer.status);
    if (Number(answer.headers.get("content-length") ?? 0) > max) {
      await answer.body?.cancel().catch(() => {});
      throw over();
    }
    if (!answer.body) return "";
    const reader = answer.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await reader.read();
      } catch {
        return "";
      }
      if (next.done) break;
      size += next.value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        throw over();
      }
      chunks.push(next.value);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  /** A read's key among the kept ones: its media type, its address and a hash of its token. Undefined: not kept. */
  private keyOf(method: string, url: string, call: Call, accept: string): string | undefined {
    if (method !== "GET" || !call.auth || !("bearer" in call.auth)) return undefined;
    return `${accept}\u0000${url}\u0000${createHash("sha256").update(call.auth.bearer).digest("base64url")}`;
  }

  /** An answer's body: its JSON, or its text for an `accept` that isn't JSON. */
  private static bodyOf(ok: boolean, accept: string, raw: string): unknown {
    if (ok && !accept.includes("json")) return raw;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  /** Counts an answer in the team's tally: every client's, so the log names every caller of GitHub. */
  private counted(method: string, url: string, free: boolean, headers: Headers | undefined): void {
    (this.options.tally ?? TALLY).count(this.options.team ?? NO_TEAM, askedOf(method, url), free, headers, this.options.clock.now());
  }

  /** Tells the observer GitHub didn't answer, and hands the error back to be thrown. */
  private missed(error: GithubError): GithubError {
    this.options.observe?.(false, error.message);
    return error;
  }

  /**
   * One request, tried again while GitHub doesn't answer (a read only) or asks to wait a short while (a rate
   * limit): the answer's status, headers and JSON (its text, for an `accept` that isn't JSON). Never throws for a
   * refusal; `rest` does.
   */
  async send(method: string, url: string, call: Call, accept = "application/vnd.github+json"): Promise<{ status: number; headers: Headers; body: unknown }> {
    const reads = call.reads ?? method === "GET";
    const kept = this.options.kept ?? KEPT;
    const key = this.keyOf(method, url, call, accept);
    let waited = false;
    for (let attempt = 1; ; attempt++) {
      const was = key === undefined ? undefined : kept.get(key);
      const headers = this.headers(call, accept);
      if (was) headers["if-none-match"] = was.etag;
      let answer: Response;
      try {
        // A timed call's step, by what it asked with the repository and numbers left out (`askedOf`).
        answer = await step("github", askedOf(method, url), () =>
          fetch(url, {
            method,
            headers,
            ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
            signal: AbortSignal.timeout(this.timeoutMs),
            // A redirect (a renamed repository's 301) is GitHub's answer, read as a refusal with its status.
            redirect: "manual",
          }),
        );
      } catch (error) {
        if (reads && attempt < TRIES) {
          await this.sleep(BACKOFF_MS[attempt - 1] ?? 2_000);
          continue;
        }
        throw this.missed(new GithubError(`GitHub can't be reached: ${(error as Error).message}`));
      }
      const raw = await this.read(answer);
      // Unchanged since it was kept: GitHub's rate limit doesn't count it, and its answer is the kept one.
      if (answer.status === 304 && was) {
        this.counted(method, url, true, answer.headers);
        this.options.observe?.(true);
        return { status: was.status, headers: new Headers(was.headers), body: Github.bodyOf(true, accept, was.raw) };
      }
      const body = Github.bodyOf(answer.ok, accept, raw);
      this.counted(method, url, false, answer.headers);
      if (answer.status >= 500 && reads && attempt < TRIES) {
        await this.sleep(BACKOFF_MS[attempt - 1] ?? 2_000);
        continue;
      }
      const nowMs = this.options.clock.now();
      const wait = rateLimited(answer.status, answer.headers, nowMs, body);
      if (wait !== undefined) {
        if (!waited && wait <= WAIT_LIMIT_MS) {
          waited = true;
          await this.sleep(wait);
          continue;
        }
        (this.options.tally ?? TALLY).spent(this.options.team ?? NO_TEAM, nowMs + wait, nowMs);
        throw this.missed(
          new GithubError(`GitHub refused (${answer.status}): ${said(answer.status, body)} (its rate limit; ask again in ${Math.ceil(wait / 60_000)} min)`, answer.status, undefined, nowMs + wait),
        );
      }
      if (key !== undefined) {
        const etag = answer.headers.get("etag");
        if (answer.ok && etag) kept.set(key, { etag, status: answer.status, headers: [...answer.headers.entries()], raw, bytes: raw.length * 2 });
        else kept.drop(key);
      }
      if (answer.status >= 500) this.missed(new GithubError(`GitHub refused (${answer.status}): ${said(answer.status, body)}`, answer.status));
      else this.options.observe?.(true);
      return { status: answer.status, headers: answer.headers, body };
    }
  }

  /** A call to GitHub's REST API (`path` from `/`): the answer's JSON, or GitHub's reason (thrown). */
  async rest(method: string, path: string, call: Call = {}): Promise<unknown> {
    const answer = await this.send(method, `${this.endpoints.api}${path}`, call);
    if (answer.status >= 200 && answer.status < 300) return answer.body;
    throw new GithubError(`GitHub refused (${answer.status}): ${said(answer.status, answer.body)}`, answer.status);
  }

  /** A REST read in another media type as text (`application/vnd.github.diff` for a PR's diff), or GitHub's reason. */
  async text(path: string, accept: string, call: Call = {}): Promise<string> {
    const answer = await this.send("GET", `${this.endpoints.api}${path}`, call, accept);
    if (answer.status >= 200 && answer.status < 300) return typeof answer.body === "string" ? answer.body : "";
    throw new GithubError(`GitHub refused (${answer.status}): ${said(answer.status, answer.body)}`, answer.status);
  }

  /**
   * Every item of a paged REST list (`path` with or without a query), 100 a page, following GitHub's `link` header
   * up to `maxPages`. `key` names the array in an answer that wraps it (`check_runs`, `statuses`).
   * An answer without the list is thrown, never read as an empty one; with `complete`, a truncated list too, before it
   * can replace known branch requirements.
   */
  async pages(path: string, call: Call & { complete?: boolean; expectedSha?: string } = {}, key?: string, maxPages = 10): Promise<unknown[]> {
    const items: unknown[] = [];
    let url: string | undefined = `${this.endpoints.api}${path}${path.includes("?") ? "&" : "?"}per_page=100`;
    for (let page = 0; url !== undefined && page < maxPages; page++) {
      const answer = await this.send("GET", url, call);
      if (answer.status < 200 || answer.status >= 300) throw new GithubError(`GitHub refused (${answer.status}): ${said(answer.status, answer.body)}`, answer.status);
      if (call.expectedSha && (answer.body as { sha?: string } | null)?.sha !== call.expectedSha) throw new Error("GitHub did not confirm the requested commit");
      const list = key === undefined ? answer.body : (answer.body as Record<string, unknown> | null)?.[key];
      if (!Array.isArray(list)) throw new Error("GitHub omitted the requested list");
      items.push(...list);
      const next = /<([^>]+)>;\s*rel="next"/.exec(answer.headers.get("link") ?? "")?.[1];
      // Only ever GitHub's own address: a `link` elsewhere would carry the token there.
      url = next !== undefined && sameApi(next, this.endpoints.api) ? next : undefined;
      if (call.complete && next && (!url || page + 1 === maxPages)) throw new Error("GitHub’s list was incomplete");
    }
    return items;
  }

  /**
   * A GraphQL query: its `data`, or GitHub's first error (thrown). A query's partial answer calls `onPartial` and returns its `data`; a mutation
   * GitHub refused answers its field null beside the error (`{ updatePullRequestBranch: null }`), and is thrown too,
   * never taken for an answer that said nothing. GraphQL's own spent limit is said with a 200 and the type
   * `RATE_LIMITED`: a refusal for the rate limit as REST's is, with when it lifts.
   */
  async graphql(query: string, variables: Record<string, unknown>, auth: Auth, onPartial?: () => void): Promise<unknown> {
    const mutation = /^\s*mutation\b/.test(query);
    const answer = await this.send("POST", `${this.endpoints.api}/graphql`, { auth, body: { query, variables }, reads: !mutation });
    if (answer.status < 200 || answer.status >= 300) throw new GithubError(`GitHub refused (${answer.status}): ${said(answer.status, answer.body)}`, answer.status);
    const body = answer.body as { data?: unknown; errors?: { message?: unknown; type?: unknown }[] } | null;
    const first = body?.errors?.[0]?.message;
    const data = body?.data;
    const empty = data === undefined || data === null || (mutation && typeof data === "object" && Object.values(data).some((field) => field === null || field === undefined));
    if (typeof first === "string" && empty) {
      const nowMs = this.options.clock.now();
      if (body?.errors?.[0]?.type !== "RATE_LIMITED") throw new GithubError(`GitHub refused: ${first}`, 200, "graphql_refused");
      const reset = Number(answer.headers.get("x-ratelimit-reset"));
      const wait = reset > 0 ? Math.max(reset * 1000 - nowMs, 0) : 60_000;
      (this.options.tally ?? TALLY).spent(this.options.team ?? NO_TEAM, nowMs + wait, nowMs);
      throw new GithubError(`GitHub refused: ${first} (its rate limit; ask again in ${Math.ceil(wait / 60_000)} min)`, 429, undefined, nowMs + wait);
    }
    if (body?.errors?.length) onPartial?.();
    return data;
  }

  /**
   * GitHub's OAuth token endpoint with the App's client: the answer's fields. GitHub says a refusal with 200 and an
   * `error`, which is thrown with its code.
   */
  async oauth(form: Record<string, string>): Promise<Record<string, unknown>> {
    let answer: Response;
    try {
      answer = await fetch(`${this.endpoints.web}/login/oauth/access_token`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "fleetd" },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "manual",
      });
    } catch (error) {
      throw new GithubError(`GitHub can't be reached: ${(error as Error).message}`);
    }
    let body: Record<string, unknown> = {};
    try {
      body = (JSON.parse(await this.read(answer)) ?? {}) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof GithubError) throw error;
    }
    if (typeof body.error === "string") {
      const words = typeof body.error_description === "string" ? body.error_description : body.error;
      throw new GithubError(`GitHub refused (${body.error}): ${words}`, answer.status, body.error);
    }
    if (!answer.ok) throw new GithubError(`GitHub refused (${answer.status})`, answer.status);
    return body;
  }

  // --- what the merge train stands on: a commit status and a merge, as the installation's token ---

  /** Sets the commit status `context` on `sha` (`statuses: write`). */
  async postStatus(repo: string, sha: string, status: { state: "pending" | "success" | "failure" | "error"; context: string; description?: string; targetUrl?: string }, auth: Auth): Promise<void> {
    if (!isGitHubRepo(repo)) throw new GithubError("Expected a GitHub repository");
    const body: Record<string, string> = { state: status.state, context: status.context };
    if (status.description !== undefined) body.description = [...status.description].slice(0, 140).join("");
    if (status.targetUrl !== undefined) body.target_url = status.targetUrl;
    await this.rest("POST", `/repos/${repo}/statuses/${sha}`, { auth, body });
  }

  /** Merges PR `number` if its head is still `sha`: the merge commit's sha. GitHub's 405 or 409 say why it didn't. */
  async merge(repo: string, number: number, merge: { sha: string; method: "merge" | "squash" | "rebase"; title?: string; message?: string }, auth: Auth): Promise<string> {
    if (!isGitHubRepo(repo)) throw new GithubError("Expected a GitHub repository");
    const body: Record<string, string> = { sha: merge.sha, merge_method: merge.method };
    if (merge.title !== undefined) body.commit_title = merge.title;
    if (merge.message !== undefined) body.commit_message = merge.message;
    const answer = (await this.rest("PUT", `/repos/${repo}/pulls/${number}/merge`, { auth, body })) as { sha?: unknown } | null;
    if (typeof answer?.sha !== "string") throw new GithubError("GitHub merged it but didn't say the merge commit", 200);
    return answer.sha;
  }
}
