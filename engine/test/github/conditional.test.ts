// GitHub's rate limit, kept: reads ask again with the ETag GitHub gave (`if-none-match`), and an unchanged answer (304)
// isn't counted against the installation's limit. A train pass over many PRs that changed nothing spends none of it,
// and a spent limit is the train's to wait for, never a refusal. Against a small ETag-serving stand-in, no database.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Service } from "../../src/area.ts";
import { Conditional, Github, GithubError, rateLimitedUntil, Tally } from "../../src/github/client.ts";
import { trainGithub } from "../../src/train/github.ts";
import { GithubRateLimited } from "../../src/train/host.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };
const instant = async () => {};
/** Nothing of GitHub's is kept in the database here (src/github/told.ts): each read is asked. */
const service = { clock, db: { transaction: async () => [] } } as unknown as Service;
const REPO = "acme/web";

/** What GitHub has: each PR's head, bumped by a push. */
const heads = new Map<number, string>();
/** GitHub's answers: those its limit counts (anything but a 304), and the 304s. */
let counted = 0;
let free = 0;
/** What each request asked with: its if-none-match, by path. */
let asked: { path: string; ifNoneMatch: string | null; auth: string | null }[] = [];
/** Set: every call is refused, GitHub's primary limit spent until this (seconds since the epoch). */
let spentUntil: number | undefined;
let server: ReturnType<typeof Bun.serve>;

const sha = (n: number, v: number) => `${String(n).padStart(4, "0")}${String(v).padStart(36, "0")}`;

function answer(request: Request, body: unknown, tag: string, extra: Record<string, string> = {}): Response {
  // GitHub's ETags vary by who asks: a token's answer is never another's.
  const etag = `W/"${tag}:${request.headers.get("authorization")}"`;
  if (request.headers.get("if-none-match") === etag) {
    free++;
    return new Response(null, { status: 304, headers: { etag, "x-ratelimit-remaining": "4000", "x-ratelimit-limit": "5000" } });
  }
  counted++;
  return Response.json(body, { headers: { etag, "x-ratelimit-remaining": String(4000 - counted), "x-ratelimit-limit": "5000", ...extra } });
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      asked.push({ path: url.pathname + url.search, ifNoneMatch: request.headers.get("if-none-match"), auth: request.headers.get("authorization") });
      if (spentUntil !== undefined) {
        counted++;
        return Response.json(
          { message: "API rate limit exceeded for installation ID 1." },
          { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(spentUntil) } },
        );
      }
      if (url.pathname === "/graphql") {
        // GraphQL's own limit, spent for 20 minutes more: said with a 200.
        const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 + 20 * 60), "x-ratelimit-resource": "graphql" };
        return Response.json({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for installation ID 1." }] }, { headers });
      }
      let m = /^\/repos\/acme\/web\/pulls\/(\d+)$/.exec(url.pathname);
      if (m) {
        const n = Number(m[1]);
        const head = heads.get(n)!;
        return answer(request, { number: n, state: "open", head: { sha: head, ref: `b${n}` }, base: { ref: "main" } }, `pull-${n}-${head}`);
      }
      m = /^\/repos\/acme\/web\/commits\/([0-9a-f]{40})\/check-runs$/.exec(url.pathname);
      if (m) {
        // Two pages: the second through the first's `link`, which a 304 must still give.
        const page = Number(url.searchParams.get("page") ?? 1);
        const runs = [{ id: page, name: `ci-${page}`, status: "completed", conclusion: "success", head_sha: m[1] }];
        const next = `<${server.url.origin}${url.pathname}?per_page=100&page=2>; rel="next"`;
        return answer(request, { total_count: 2, check_runs: runs }, `runs-${m[1]}-${page}`, page === 1 ? { link: next } : {});
      }
      m = /^\/repos\/acme\/web\/commits\/([0-9a-f]{40})\/status$/.exec(url.pathname);
      if (m && m[1] === sha(5, 1)) {
        const second = url.searchParams.has("page");
        const next = `<${server.url.origin}${url.pathname}?per_page=100&page=2>; rel="next"`;
        const status = second ? { context: "build", state: "failure" } : { context: "lint", state: "success" };
        return answer(request, { sha: m[1], statuses: [status] }, status.context, second ? {} : { link: next });
      }
      if (m) return answer(request, { state: "success", statuses: [{ context: "lint", state: "success" }] }, `status-${m[1]}`);
      if (url.pathname === "/repos/acme/web/rules/branches/main") return answer(request, [], "rules");
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  });
});

afterAll(() => server.stop(true));

let kept: Conditional;
let lines: string[];
let tally: Tally;
const client = (token = "ghs_one") => ({ github: new Github({ api: server.url.origin, web: server.url.origin }, { clock, sleep: instant, team: "t1", kept, tally }), auth: { bearer: token } });

beforeEach(() => {
  heads.clear();
  counted = 0;
  free = 0;
  asked = [];
  spentUntil = undefined;
  kept = new Conditional();
  lines = [];
  tally = new Tally((line) => lines.push(line));
});

test("a read asks again with its ETag: unchanged is a 304 GitHub doesn't count, answered as before; changed is read anew", async () => {
  heads.set(1, sha(1, 1));
  const { github, auth } = client();
  const first = (await github.rest("GET", `/repos/${REPO}/pulls/1`, { auth })) as { head: { sha: string } };
  expect(asked.at(-1)!.ifNoneMatch).toBeNull();
  // What a caller does to its answer never reaches the next.
  first.head.sha = "changed by its caller";
  const again = (await github.rest("GET", `/repos/${REPO}/pulls/1`, { auth })) as { head: { sha: string } };
  expect(asked.at(-1)!.ifNoneMatch).toStartWith('W/"pull-1-');
  expect(again.head.sha).toBe(sha(1, 1));
  expect([counted, free]).toEqual([1, 1]);
  // A push: GitHub answers the new head, counted, and that is what is kept next.
  heads.set(1, sha(1, 2));
  expect(((await github.rest("GET", `/repos/${REPO}/pulls/1`, { auth })) as { head: { sha: string } }).head.sha).toBe(sha(1, 2));
  expect(((await github.rest("GET", `/repos/${REPO}/pulls/1`, { auth })) as { head: { sha: string } }).head.sha).toBe(sha(1, 2));
  expect([counted, free]).toEqual([2, 2]);
  // Another token is never answered what this one was: it asks with no ETag of the first's.
  const other = client("ghs_two");
  await other.github.rest("GET", `/repos/${REPO}/pulls/1`, { auth: other.auth });
  expect(asked.at(-1)).toMatchObject({ ifNoneMatch: null, auth: "Bearer ghs_two" });
  // A write is never conditional, nor kept.
  expect(kept.size).toBe(2);
});

test("a landing commit reads every page of both check runs and commit statuses, even on a 304", async () => {
  const github = trainGithub(async () => client());
  await expect(github.checks(service, "t1", REPO, sha(6, 1), "main", true)).rejects.toThrow("requested commit");
  for (let i = 0; i < 2; i++) {
    const { runs, statuses } = await github.checks(service, "t1", REPO, sha(5, 1), "main", true);
    expect(runs.map((r) => r.name)).toEqual(["ci-1", "ci-2"]);
    expect(statuses.map((s) => s.state)).toEqual(["success", "failure"]);
  }
});

test("GitHub's spent rate limit is the train's to wait for: never a refusal, never read as no rules, with the time it lifts", async () => {
  heads.set(1, sha(1, 1));
  spentUntil = Math.floor(NOW / 1000) + 25 * 60;
  const github = trainGithub(async () => client());
  // Never a plain GithubError, which the enqueue takes for a PR it can't read, and refuses.
  const read = await github.pull(service, "t1", REPO, 1).catch((error: unknown) => error);
  expect(read).toBeInstanceOf(GithubRateLimited);
  expect(read).toMatchObject({ retryAtMs: spentUntil * 1000, message: "waiting for GitHub's rate limit, which lifts at 07:33 UTC" });
  // A read that takes a 403 for "none" (no rules, no protection) doesn't take a spent limit for one.
  await expect(github.rules(service, "t1", REPO, "main")).rejects.toBeInstanceOf(GithubRateLimited);
  await expect(github.required(service, "t1", REPO, "main")).rejects.toBeInstanceOf(GithubRateLimited);
  // The client says when: the error carries the reset, and the log says the team's calls once per spell.
  const { github: raw, auth } = client();
  const error = await raw.rest("GET", `/repos/${REPO}/pulls/1`, { auth }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(GithubError);
  expect(rateLimitedUntil(error)).toBe(spentUntil * 1000);
  expect(lines).toEqual([
    "github: team t1: 1 calls GitHub counted and 0 answered 304 in 0 min, 0 of 5000 left at the least: GET /repos/:repo/pulls/:n 1; GitHub's rate limit is spent until 2031-05-06T07:33:09.000Z",
  ]);
  // Lifted: the read goes on.
  spentUntil = undefined;
  expect((await github.pull(service, "t1", REPO, 1)).head.sha).toBe(sha(1, 1));
});

test("GraphQL's own spent limit, said with a 200, is waited for as REST's is: no refusal of the PR, no repo without workflows", async () => {
  const github = trainGithub(async () => client());
  const lifts = { retryAtMs: NOW + 20 * 60_000 };
  await expect(github.workflowFiles(service, "t1", REPO, "main")).rejects.toMatchObject(lifts);
  await expect(github.people(service, "t1", REPO, [1])).rejects.toMatchObject(lifts);
  const error = await github.workflowFiles(service, "t1", REPO, "main").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(GithubRateLimited);
});
