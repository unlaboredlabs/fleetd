// GitHub pull request comments and review threads (`pr_get { threads: true }`, `pr_comment`, `pr_thread_resolve`),
// over two instances against a stand-in GitHub on a loopback port: paging, author mapping, untrusted text redaction
// and clipping, anti-spoofing, connected person tokens vs fleetd App fallback, idempotency on sequential and
// concurrent retries, cross-repo/cross-PR ownership checks, error handling (never returning `[]` on GitHub failure),
// the `isOwn(number)` dispatch seam, multi-team isolation, and zero extra GitHub calls when threads are not asked for.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type {
  Change,
  ChangeThread,
  ChangeThreadEventData,
  GithubConnectOutput,
  PrCommentOutput,
  PrDiffOutput,
  PrFilesOutput,
  PrGetOutput,
  PrListOutput,
  PrThreadResolveOutput,
} from "fleetd/contracts";
import { formatAgentComment, formatAppPersonComment, openFindings, readPeople, REVIEW_MARK } from "fleetd/hub/reviews/people_rules";
import { TRAIN_MARK } from "fleetd/hub/train/text";
import { ownNumber } from "fleetd/shared/git_host";
import type { Deps } from "../../src/github/app.ts";
import { githubArea } from "../../src/github/area.ts";
import type { Sealing } from "../../src/github/sealing.ts";
import type { Instance } from "../../src/instance.ts";
import { area as people } from "../../src/people/area.ts";
import { area as tasks } from "../../src/tasks/area.ts";
import { trainArea } from "../../src/train/area.ts";
import { TRAIN } from "../../src/train/deps.ts";
import { githubThreads, loadAppPersonCommentsForPrs } from "../../src/train/github_threads.ts";
import { type ChangeThreads, type ChangeThreadsBackend, defaultThreads, listThreads, prComment } from "../../src/train/threads.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { database, instance, key, mcpClient, personKey, project, stopWith, team, type TestDb } from "../harness.ts";
import { bound, githubPerson, type StandIn, standIn } from "../github/standin.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };
const sealing: Sealing = { seal, open };
const HEAD = "a".repeat(40);
const REPO = "acme/app";
const PR_NUM = 5;
const PR_URL = `https://github.com/${REPO}/pull/${PR_NUM}`;
const VERIFIER = "v".repeat(43);
const CALLBACK = "http://127.0.0.1:43124/github/callback";

type Refused = { refused: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

type FakeComment = {
  id: string;
  databaseId: number;
  body: string;
  createdAt: string;
  updatedAt?: string;
  author: { login: string; __typename: "User" | "Bot" } | null;
};

type FakeThread = {
  id: string;
  repo: string;
  prNumber: number;
  path: string;
  line: number | null;
  startLine: number | null;
  originalLine: number | null;
  originalStartLine: number | null;
  diffSide: "LEFT" | "RIGHT";
  isOutdated: boolean;
  isResolved: boolean;
  resolvedBy: { login: string; __typename: "User" | "Bot" } | null;
  comments: FakeComment[];
};

let db: TestDb;
let gh: StandIn;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let m1: Awaited<ReturnType<typeof project>>;
let ada: Client; // connected person (p_234567ab -> login "ada-gh")
let bo: Client; // unconnected person (p_234567cd)
let cy: Client; // lapsed person (p_234567ef -> login "cy-gh", marked lapsed)
let reader: Client; // read-only human (p_234567gh)
let botOperate: Client; // non-human operate key
let otherTeam: Client; // team B owner
let adaToken: string;

let fakeThreads: FakeThread[] = [];
let fakeIssueComments: FakeComment[] = [];
let nextId = 100;
let pageSizeThreads = 100;
let pageSizeIssue = 100;
let pageSizeInner = 100;
let graphqlOverride: ((query: string, variables: Record<string, unknown>, auth: string | null) => unknown) | undefined;
let restPostHold: (() => Promise<void>) | undefined;
let restPostFail: number | undefined;
let graphqlCalls: { query: string; variables: Record<string, unknown>; auth: string | null }[] = [];
let restPosts: { path: string; body: Record<string, unknown>; auth: string | null }[] = [];

async function asTeam(teamId: string, work: (tx: Bun.TransactionSQL) => Promise<unknown>) {
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    await work(tx);
  });
}

function authLogin(auth: string | null): { login: string; __typename: "User" | "Bot" } {
  const token = auth?.replace(/^Bearer /, "") ?? "";
  if (token === adaToken) return { login: "ada-gh", __typename: "User" };
  return { login: "fleetd-dev", __typename: "Bot" };
}

function threadPayload(t: FakeThread, innerLimit = pageSizeInner) {
  const slice = t.comments.slice(0, innerLimit);
  return {
    __typename: "PullRequestReviewThread",
    id: t.id,
    path: t.path,
    line: t.line,
    startLine: t.startLine,
    originalLine: t.originalLine,
    originalStartLine: t.originalStartLine,
    diffSide: t.diffSide,
    isOutdated: t.isOutdated,
    isResolved: t.isResolved,
    resolvedBy: t.resolvedBy,
    pullRequest: { number: t.prNumber, repository: { nameWithOwner: t.repo } },
    comments: {
      pageInfo: {
        hasNextPage: t.comments.length > innerLimit,
        endCursor: t.comments.length > innerLimit ? String(innerLimit) : null,
      },
      nodes: slice,
    },
  };
}

function installFakeGithubHandlers() {
  gh.graphql = async (query, variables) => {
    const lastAsked = gh.asked.at(-1);
    const auth = lastAsked?.authorization ?? null;
    graphqlCalls.push({ query, variables, auth });
    if (graphqlOverride) {
      const overridden = graphqlOverride(query, variables, auth);
      if (overridden !== undefined) return overridden;
    }

    // 1. pr_get / pr_list pullRequest metadata query (not our threads query)
    if (query.includes("statusCheckRollup") || query.includes("pullRequests(")) {
      const pull = {
        number: PR_NUM,
        title: "Ship threads",
        state: "OPEN",
        isDraft: false,
        author: { login: "ada-gh" },
        headRefName: "fleetd/T1-threads",
        headRefOid: HEAD,
        createdAt: "2031-05-01T00:00:00Z",
        updatedAt: "2031-05-02T00:00:00Z",
        mergedAt: null,
        closedAt: null,
        reviewDecision: "REVIEW_REQUIRED",
        url: PR_URL,
      };
      const commits = {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                contexts: {
                  nodes: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci/1", startedAt: null, completedAt: null }],
                },
              },
            },
          },
        ],
      };
      if (query.includes("pullRequest(number")) {
        return {
          data: {
            repository: {
              pullRequest: {
                ...pull,
                body: "Body text",
                baseRefName: "main",
                additions: 10,
                deletions: 2,
                changedFiles: 1,
                mergeCommit: null,
                commits,
                reviews: { nodes: [] },
              },
            },
          },
        };
      }
      return {
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ ...pull, ...(query.includes("[OPEN]") ? { commits } : {}) }],
            },
          },
        },
      };
    }

    // 2. Ownership lookup or inner comments pagination: `node(id: $threadId)`
    if (query.includes("node(id: $threadId)")) {
      const id = String(variables.threadId ?? "");
      const ic = fakeIssueComments.find((c) => c.id === id);
      if (ic) {
        return { data: { node: { __typename: "IssueComment" } } };
      }
      const owningThreadByComment = fakeThreads.find((x) => x.comments.some((c) => c.id === id));
      if (owningThreadByComment) {
        const c = owningThreadByComment.comments.find((x) => x.id === id)!;
        return {
          data: {
            node: {
              __typename: "PullRequestReviewComment",
              id: c.id,
              databaseId: c.databaseId,
              pullRequest: { number: owningThreadByComment.prNumber, repository: { nameWithOwner: owningThreadByComment.repo } },
            },
          },
        };
      }
      const t = fakeThreads.find((x) => x.id === id);
      if (!t) return { data: { node: null } };
      if (variables.after !== undefined) {
        const start = Number(variables.after);
        const slice = t.comments.slice(start, start + pageSizeInner);
        const nextIdx = start + slice.length;
        return {
          data: {
            node: {
              comments: {
                pageInfo: { hasNextPage: nextIdx < t.comments.length, endCursor: nextIdx < t.comments.length ? String(nextIdx) : null },
                nodes: slice,
              },
            },
          },
        };
      }
      return { data: { node: threadPayload(t) } };
    }

    // 3. Mutations: reply / resolve / unresolve
    if (query.includes("addPullRequestReviewThreadReply")) {
      const id = String(variables.threadId ?? "");
      const body = String(variables.body ?? "");
      const t = fakeThreads.find((x) => x.id === id);
      if (!t) return { errors: [{ message: "Could not resolve to a node with the global id" }] };
      const dbId = ++nextId;
      const c: FakeComment = {
        id: `PRRC_${dbId}`,
        databaseId: dbId,
        body,
        createdAt: "2031-05-06T07:08:09.000Z",
        author: authLogin(auth),
      };
      t.comments.push(c);
      return { data: { addPullRequestReviewThreadReply: { comment: c } } };
    }
    if (query.includes("resolveReviewThread(") || query.includes("unresolveReviewThread(")) {
      const id = String(variables.threadId ?? "");
      const resolving = !query.includes("unresolveReviewThread(");
      const t = fakeThreads.find((x) => x.id === id);
      if (!t) return { errors: [{ message: "Not found" }] };
      t.isResolved = resolving;
      t.resolvedBy = resolving ? authLogin(auth) : null;
      const field = resolving ? "resolveReviewThread" : "unresolveReviewThread";
      return { data: { [field]: { thread: threadPayload(t) } } };
    }

    // 4. Recent review threads lookup after REST line comment creation
    if (query.includes("reviewThreads(last: 20)")) {
      const repoFull = `${variables.owner}/${variables.name}`.toLowerCase();
      const prNum = Number(variables.number);
      const matching = fakeThreads.filter((t) => t.repo.toLowerCase() === repoFull && t.prNumber === prNum).slice(-20);
      return {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: { nodes: matching.map((t) => threadPayload(t, 100)) },
            },
          },
        },
      };
    }

    // 5. Threads first page / reviewThreads page / issue comments page
    const repoFull = `${variables.owner}/${variables.name}`.toLowerCase();
    const prNum = Number(variables.number);
    const prThreads = fakeThreads.filter((t) => t.repo.toLowerCase() === repoFull && t.prNumber === prNum);

    if (variables.after === undefined && query.includes("reviewThreads(") && query.includes("comments(first:")) {
      const tSlice = prThreads.slice(0, pageSizeThreads);
      const cSlice = fakeIssueComments.slice(0, pageSizeIssue);
      return {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: prThreads.length > tSlice.length, endCursor: prThreads.length > tSlice.length ? String(tSlice.length) : null },
                nodes: tSlice.map((t) => threadPayload(t)),
              },
              comments: {
                pageInfo: { hasNextPage: fakeIssueComments.length > cSlice.length, endCursor: fakeIssueComments.length > cSlice.length ? String(cSlice.length) : null },
                nodes: cSlice,
              },
            },
          },
        },
      };
    }
    if (query.includes("reviewThreads(first:")) {
      const start = Number(variables.after ?? 0);
      const slice = prThreads.slice(start, start + pageSizeThreads);
      const nextIdx = start + slice.length;
      return {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: nextIdx < prThreads.length, endCursor: nextIdx < prThreads.length ? String(nextIdx) : null },
                nodes: slice.map((t) => threadPayload(t)),
              },
            },
          },
        },
      };
    }
    if (query.includes("comments(first:")) {
      const start = Number(variables.after ?? 0);
      const slice = fakeIssueComments.slice(start, start + pageSizeIssue);
      const nextIdx = start + slice.length;
      return {
        data: {
          repository: {
            pullRequest: {
              comments: {
                pageInfo: { hasNextPage: nextIdx < fakeIssueComments.length, endCursor: nextIdx < fakeIssueComments.length ? String(nextIdx) : null },
                nodes: slice,
              },
            },
          },
        },
      };
    }
    return undefined;
  };

  gh.extra = async (request, url) => {
    const path = url.pathname;
    const auth = request.headers.get("authorization");
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    if (path === `/repos/${REPO}/pulls/${PR_NUM}` && request.method === "GET") {
      if (request.headers.get("accept") === "application/vnd.github.diff") {
        return new Response("diff --git a/src/a.ts b/src/a.ts\n", { headers: { "content-type": "text/plain" } });
      }
      return json({ number: PR_NUM, head: { sha: HEAD }, base: { ref: "main" } });
    }
    if (path === `/repos/${REPO}/pulls/${PR_NUM}/files` && request.method === "GET") {
      return json([{ filename: "src/a.ts", status: "modified", additions: 2, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new" }]);
    }
    if (path === `/repos/${REPO}/issues/${PR_NUM}/comments` && request.method === "POST") {
      if (restPostFail !== undefined) {
        const status = restPostFail;
        restPostFail = undefined;
        return json({ message: `Injected HTTP ${status}` }, status);
      }
      const bodyObj = JSON.parse(gh.asked.at(-1)!.body) as Record<string, unknown>;
      restPosts.push({ path, body: bodyObj, auth });
      const hold = restPostHold;
      restPostHold = undefined;
      if (hold) await hold();
      const dbId = ++nextId;
      const actor = authLogin(auth);
      const c: FakeComment = {
        id: `IC_${dbId}`,
        databaseId: dbId,
        body: String(bodyObj.body ?? ""),
        createdAt: "2031-05-06T07:08:09.000Z",
        author: actor,
      };
      fakeIssueComments.push(c);
      return json(
        {
          id: dbId,
          node_id: c.id,
          body: c.body,
          created_at: c.createdAt,
          user: { login: actor.__typename === "Bot" ? `${actor.login}[bot]` : actor.login, type: actor.__typename },
        },
        201,
      );
    }
    if (path === `/repos/${REPO}/pulls/${PR_NUM}/comments` && request.method === "POST") {
      const bodyObj = JSON.parse(gh.asked.at(-1)!.body) as Record<string, unknown>;
      restPosts.push({ path, body: bodyObj, auth });
      const hold = restPostHold;
      restPostHold = undefined;
      if (hold) await hold();
      const dbId = ++nextId;
      const threadId = `PRRT_${dbId}`;
      const actor = authLogin(auth);
      const c: FakeComment = {
        id: `PRRC_${dbId}`,
        databaseId: dbId,
        body: String(bodyObj.body ?? ""),
        createdAt: "2031-05-06T07:08:09.000Z",
        author: actor,
      };
      fakeThreads.push({
        id: threadId,
        repo: REPO,
        prNumber: PR_NUM,
        path: String(bodyObj.path ?? ""),
        line: typeof bodyObj.line === "number" ? bodyObj.line : null,
        startLine: typeof bodyObj.start_line === "number" ? bodyObj.start_line : null,
        originalLine: typeof bodyObj.line === "number" ? bodyObj.line : null,
        originalStartLine: typeof bodyObj.start_line === "number" ? bodyObj.start_line : null,
        diffSide: bodyObj.side === "LEFT" ? "LEFT" : "RIGHT",
        isOutdated: false,
        isResolved: false,
        resolvedBy: null,
        comments: [c],
      });
      return json(
        {
          id: dbId,
          node_id: c.id,
          body: c.body,
          created_at: c.createdAt,
          user: { login: actor.__typename === "Bot" ? `${actor.login}[bot]` : actor.login, type: actor.__typename },
        },
        201,
      );
    }
    return undefined;
  };
}

let appDeps: Deps;

beforeAll(async () => {
  db = await database();
  gh = standIn();
  appDeps = { endpoints: { api: gh.url, web: gh.url }, sealing, sleep: async () => {}, app: gh.app };
  const threads = defaultThreads(appDeps);
  const areas = [githubArea(appDeps, threads), people, tasks, trainArea({ ...TRAIN, threads })];
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  const ports = [one.httpPort, two.httpPort];

  ada = (await githubPerson(db, ports, a, "a", "p_234567ab", { name: "Ada", role: "owner", createdMs: NOW })).client;
  bo = (await githubPerson(db, ports, a, "a", "p_234567cd", { name: "Bo", role: "member", createdMs: NOW })).client;
  cy = (await githubPerson(db, ports, a, "a", "p_234567ef", { name: "Cy", role: "member", createdMs: NOW })).client;
  const readerSecret = await personKey(db, a, "ReadOnly", "p_234567gh", { role: "member", grant: "read", createdMs: NOW });
  reader = await mcpClient(ports, "a", readerSecret);
  botOperate = await mcpClient(ports, "a", await key(db, a, "Bot Worker", { role: "operate" }));
  otherTeam = (await githubPerson(db, ports, b, "b", "p_77777777", { name: "Other", role: "owner", createdMs: NOW })).client;

  m1 = await project(db, a, "m1", "p1", "Ship app");
  gh.installs = [{ id: 11, account: "acme", all: true, repos: [REPO] }];
  await bound(db.admin, a, { id: 11, account: "acme" }, "p_234567ab");

  const change: Change = {
    changeId: "X1",
    repo: REPO,
    prNumber: PR_NUM,
    prUrl: PR_URL,
    branch: "fleetd/T1-threads",
    headSha: HEAD,
    projectRef: m1.projectRef,
    workstreamId: m1.workstreamId,
    state: "queued",
    reviews: [],
    createdAt: "2031-05-01T00:00:00.000Z",
    updatedAt: "2031-05-03T00:00:00.000Z",
  };
  await asTeam(a, async (tx) => {
    await tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values (${REPO}, 'm1', 'p1', 0)`;
    await tx`insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data) values (${REPO}, ${PR_NUM}, 'queued', 'm1', 'p1', 1, ${change}::jsonb)`;
  });

  // Connect Ada's GitHub account and capture her real issued user token from the stand-in.
  const beforeTokens = new Set(gh.granted);
  const connectedAda = await ada.call<GithubConnectOutput>("github_connect", {
    code: gh.signInCode("ada-gh", VERIFIER),
    codeVerifier: VERIFIER,
    redirectUri: CALLBACK,
  });
  expect(connectedAda.me.login).toBe("ada-gh");
  adaToken = [...gh.granted].find((t) => !beforeTokens.has(t))!;
  expect(adaToken).toStartWith("ghu_");

  // Connect Cy and then mark Cy's GitHub account lapsed to test fallback to App.
  await cy.call<GithubConnectOutput>("github_connect", {
    code: gh.signInCode("cy-gh", VERIFIER),
    codeVerifier: VERIFIER,
    redirectUri: CALLBACK,
  });
  await asTeam(a, (tx) => tx`update github_accounts set data = data || '{"lapsed": true}'::jsonb where person_id = 'p_234567ef'`);

  installFakeGithubHandlers();
});

afterAll(() => stopWith(() => gh.stop(), db, one, two));

beforeEach(async () => {
  gh.failNext = [];
  fakeThreads = [];
  fakeIssueComments = [];
  pageSizeThreads = 100;
  pageSizeIssue = 100;
  pageSizeInner = 100;
  graphqlOverride = undefined;
  restPostHold = undefined;
  restPostFail = undefined;
  graphqlCalls = [];
  restPosts = [];
  await db.admin`delete from events where team_id = ${a} and type = 'change.thread'`;
  await db.admin`delete from github_reads where team_id = ${a} and (subject like 'comment:%' or subject like 'threads_meta:%')`;
});

test("default PR detail still needs only the existing GitHub metadata call for actions and history", async () => {
  const view = await ada.call<PrGetOutput>("pr_get", { repo: REPO, number: PR_NUM });
  expect(view.can).toContain("hold");
  expect(view.record?.checks).toMatchObject([{ name: "ci", result: "success", sha: HEAD }]);
  expect(view.record?.history).toEqual([]);
  expect(graphqlCalls).toHaveLength(1);
  expect(graphqlCalls[0]?.query).toContain("pullRequest(number");
  expect(restPosts).toHaveLength(0);
});

test("pr_get with threads: true maps general, line, range, outdated and resolved threads with paging, author mapping, redaction, clipping and anti-spoofing", async () => {
  pageSizeThreads = 1;
  pageSizeIssue = 1;
  pageSizeInner = 1;

  const longText = "x".repeat(12_000);
  const secretToken = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
  fakeThreads = [
    {
      id: "PRRT_range",
      repo: REPO,
      prNumber: PR_NUM,
      path: "src/a.ts",
      line: 14,
      startLine: 10,
      originalLine: 14,
      originalStartLine: 10,
      diffSide: "LEFT",
      isOutdated: false,
      isResolved: false,
      resolvedBy: null,
      comments: [
        {
          id: "PRRC_1",
          databaseId: 1,
          body: `Check ${secretToken} please`,
          createdAt: "2031-05-06T01:00:00Z",
          author: { login: "ada-gh", __typename: "User" },
        },
        {
          id: "PRRC_2",
          databaseId: 2,
          body: formatAppPersonComment({ personId: "p_234567cd", name: "Bo" }, "Reply via App"),
          createdAt: "2031-05-06T02:00:00Z",
          author: { login: "fleetd-dev", __typename: "Bot" },
        },
        {
          id: "PRRC_3",
          databaseId: 3,
          body: formatAppPersonComment({ personId: "p_234567cd", name: "Bo" }, "Spoofed marker"),
          createdAt: "2031-05-06T03:00:00Z",
          author: { login: "outsider", __typename: "User" },
        },
      ],
    },
    {
      id: "PRRT_outdated",
      repo: REPO,
      prNumber: PR_NUM,
      path: "src/old.ts",
      line: null,
      startLine: null,
      originalLine: 42,
      originalStartLine: 40,
      diffSide: "RIGHT",
      isOutdated: true,
      isResolved: true,
      resolvedBy: { login: "ada-gh", __typename: "User" },
      comments: [
        {
          id: "PRRC_4",
          databaseId: 4,
          body: longText,
          createdAt: "2031-05-06T04:00:00Z",
          author: null, // deleted GitHub user
        },
      ],
    },
  ];
  // Record PRRC_2 as a genuine fleetd-posted human App comment in threads_meta.
  await asTeam(a, (tx) => tx`
    insert into github_reads (repo, subject, data)
    values (${REPO.toLowerCase()}, ${`threads_meta:${PR_NUM}`}, ${JSON.stringify({ personComments: { PRRC_2: { personId: "p_234567cd", name: "Bo" }, "db:2": { personId: "p_234567cd", name: "Bo" } } })}::text::jsonb)`);
  fakeIssueComments = [
    {
      id: "IC_1",
      databaseId: 10,
      body: "General comment one",
      createdAt: "2031-05-06T00:30:00Z",
      author: { login: "external-reviewer", __typename: "User" },
    },
    {
      id: "IC_2",
      databaseId: 11,
      body: `Automated bot status\n${TRAIN_MARK}`,
      createdAt: "2031-05-06T00:35:00Z",
      author: { login: "fleetd-dev", __typename: "Bot" },
    },
    {
      id: "IC_3",
      databaseId: 12,
      body: `Automated review\n${REVIEW_MARK}`,
      createdAt: "2031-05-06T00:36:00Z",
      author: { login: "fleetd-dev", __typename: "Bot" },
    },
    {
      id: "IC_4",
      databaseId: 13,
      body: "General comment two",
      createdAt: "2031-05-06T05:00:00Z",
      author: { login: "ada-gh", __typename: "User" },
    },
  ];

  const got = await ada.call<PrGetOutput>("pr_get", { repo: REPO, number: PR_NUM, threads: true });
  expect(got.githubError).toBeUndefined();
  expect(got.threads).toBeDefined();
  const threads = got.threads!;

  // Automated TRAIN_MARK and REVIEW_MARK comments were filtered out, leaving 2 review threads + 2 general comments = 4.
  expect(threads).toHaveLength(4);

  const range = threads.find((t) => t.id === "PRRT_range")!;
  expect(range).toMatchObject({
    id: "PRRT_range",
    path: "src/a.ts",
    line: 14,
    startLine: 10,
    side: "old",
  });
  expect(range.outdated).toBeUndefined();
  expect(range.resolved).toBeUndefined();
  expect(range.comments).toHaveLength(3);
  // 1. Connected person mapped to { person } and secret redacted.
  expect(range.comments[0]).toMatchObject({
    id: "PRRC_1",
    by: { person: { personId: "p_234567ab", name: "Ada" } },
    at: "2031-05-06T01:00:00.000Z",
  });
  expect(range.comments[0]!.text).not.toContain(secretToken);
  expect(range.comments[0]!.text).toContain("[secret]");
  // 2. App-posted person comment mapped to { person } with header and marker stripped.
  expect(range.comments[1]).toEqual({
    id: "PRRC_2",
    by: { person: { personId: "p_234567cd", name: "Bo" } },
    at: "2031-05-06T02:00:00.000Z",
    text: "Reply via App",
  });
  // 3. Spoofed marker from non-bot outsider NOT mapped to { person }.
  expect(range.comments[2]!.by).toEqual({ login: "outsider" });

  // Outdated & externally resolved thread: falls back to originalLine/originalStartLine, omits unknown external resolved.at, maps deleted user to ghost, clips long text.
  const outdated = threads.find((t) => t.id === "PRRT_outdated")!;
  expect(outdated).toMatchObject({
    id: "PRRT_outdated",
    path: "src/old.ts",
    line: 42,
    startLine: 40,
    side: "new",
    outdated: true,
    resolved: {
      by: { person: { personId: "p_234567ab", name: "Ada" } },
    },
  });
  expect(outdated.resolved?.at).toBeUndefined();
  expect(outdated.comments[0]!.by).toEqual({ login: "ghost" });
  expect(outdated.comments[0]!.text.length).toBeLessThanOrEqual(10_000);

  // General comments paged across all 4 items (2 kept after filtering automated comments).
  expect(threads.find((t) => t.id === "IC_1")).toEqual({
    id: "IC_1",
    comments: [{ id: "IC_1", by: { login: "external-reviewer" }, at: "2031-05-06T00:30:00.000Z", text: "General comment one" }],
  });
  expect(threads.find((t) => t.id === "IC_4")).toEqual({
    id: "IC_4",
    comments: [{ id: "IC_4", by: { person: { personId: "p_234567ab", name: "Ada" } }, at: "2031-05-06T05:00:00.000Z", text: "General comment two" }],
  });
  expect(threads.some((t) => t.id === "IC_2" || t.id === "IC_3")).toBe(false);

  // Verify cursor paging actually ran multiple GraphQL calls (outer reviewThreads, outer comments, inner thread comments).
  expect(graphqlCalls.some((c) => c.query.includes("reviewThreads(first:") && c.variables.after !== undefined)).toBe(true);
  expect(graphqlCalls.some((c) => c.query.includes("comments(first:") && c.variables.after !== undefined)).toBe(true);
  expect(graphqlCalls.some((c) => c.query.includes("node(id: $threadId)") && c.variables.after !== undefined)).toBe(true);
});

test("pr_comment posts general, single-line, multi-line range and thread replies using the person's own token or App fallback, never leaking or crossing tokens", async () => {
  // 1. Connected person (Ada) posts a general comment -> uses Ada's exact user token and raw text.
  const general = await ada.call<PrCommentOutput>("pr_comment", { repo: REPO, number: PR_NUM, text: "Looks good overall." });
  expect(general.comment.by).toEqual({ person: { personId: "p_234567ab", name: "Ada" } });
  expect(general.comment.text).toBe("Looks good overall.");
  expect(JSON.stringify(general)).not.toContain(adaToken);
  expect(restPosts[0]!.path).toBe(`/repos/${REPO}/issues/${PR_NUM}/comments`);
  expect(restPosts[0]!.auth).toBe(`Bearer ${adaToken}`);
  expect(restPosts[0]!.body).toEqual({ body: "Looks good overall." });

  // 2. Connected person (Ada) posts a multi-line range comment on old side -> sends start_line/start_side/LEFT/commit_id and returns real PRRT_ thread id.
  const range = await ada.call<PrCommentOutput>("pr_comment", {
    repo: REPO,
    number: PR_NUM,
    path: "src/a.ts",
    startLine: 10,
    line: 14,
    side: "old",
    text: "Tighten this range.",
  });
  expect(range.thread.id).toStartWith("PRRT_");
  expect(range.thread).toMatchObject({ path: "src/a.ts", startLine: 10, line: 14, side: "old" });
  expect(restPosts[1]!.path).toBe(`/repos/${REPO}/pulls/${PR_NUM}/comments`);
  expect(restPosts[1]!.auth).toBe(`Bearer ${adaToken}`);
  expect(restPosts[1]!.body).toEqual({
    body: "Tighten this range.",
    commit_id: HEAD,
    path: "src/a.ts",
    line: 14,
    side: "LEFT",
    start_line: 10,
    start_side: "LEFT",
  });

  // 3. Unconnected person (Bo) posts a single-line comment -> MUST NOT use Ada's token! Uses App token with person attribution that blocks in openFindings.
  const boLine = await bo.call<PrCommentOutput>("pr_comment", {
    repo: REPO,
    number: PR_NUM,
    path: "src/a.ts",
    line: 20,
    text: "Handle edge case.",
  });
  expect(boLine.thread.id).toStartWith("PRRT_");
  expect(boLine.comment.by).toEqual({ person: { personId: "p_234567cd", name: "Bo" } });
  expect(boLine.comment.text).toBe("Handle edge case.");
  const boPost = restPosts[2]!;
  expect(boPost.auth).not.toBe(`Bearer ${adaToken}`);
  expect(boPost.auth).toStartWith("Bearer ghs_");
  expect(String(boPost.body.body)).toContain("**Bo** (via fleetd):");
  expect(String(boPost.body.body)).toContain("<!-- fleetd:person");
  // Verify the posted comment is recorded in threads_meta and blocks in the people gate!
  const appPersonCommentsByPr = await loadAppPersonCommentsForPrs(one.service, a, REPO, [PR_NUM]);
  const findings = readPeople(
    {
      repository: {
        [`p${PR_NUM}`]: {
          author: { login: "fleetd-dev" },
          reviews: { nodes: [] },
          reviewThreads: {
            nodes: fakeThreads
              .filter((t) => t.id === boLine.thread.id)
              .map((t) => ({ ...t, comments: { nodes: t.comments } })),
          },
        },
      },
    },
    [PR_NUM],
    { appPersonCommentsByPr },
  ).get(PR_NUM)!;
  expect(findings).toHaveLength(1);
  expect(findings[0]!.by).toBe("Bo");
  expect(findings[0]!.said[0]!.text).toBe("Handle edge case.");

  // 4. Lapsed person (Cy) replies in Bo's thread -> falls back to App token naming Cy.
  const cyReply = await cy.call<PrCommentOutput>("pr_comment", {
    repo: REPO,
    number: PR_NUM,
    replyTo: boLine.thread.id,
    text: "Agreed, good catch.",
  });
  expect(cyReply.thread.id).toBe(boLine.thread.id);
  expect(cyReply.thread.comments).toHaveLength(2);
  expect(cyReply.comment.by).toEqual({ person: { personId: "p_234567ef", name: "Cy" } });
  expect(cyReply.comment.text).toBe("Agreed, good catch.");
  const replyCall = graphqlCalls.find((c) => c.query.includes("addPullRequestReviewThreadReply"))!;
  expect(replyCall.auth).not.toBe(`Bearer ${adaToken}`);
  expect(replyCall.auth).toStartWith("Bearer ghs_");

  // 5. Non-human operate key posts via App without a person marker (does NOT block in openFindings).
  const botLine = await botOperate.call<PrCommentOutput>("pr_comment", {
    repo: REPO,
    number: PR_NUM,
    path: "src/a.ts",
    line: 25,
    text: "Automated note.",
  });
  const botPost = restPosts.at(-1)!;
  expect(botPost.auth).toStartWith("Bearer ghs_");
  expect(String(botPost.body.body)).toBe(formatAgentComment("Bot Worker", "Automated note."));
  expect(String(botPost.body.body)).not.toContain("fleetd:person");
  const botFindings = openFindings({
    author: { login: "fleetd-dev" },
    reviews: { nodes: [] },
    reviewThreads: {
      nodes: fakeThreads
        .filter((t) => t.id === botLine.thread.id)
        .map((t) => ({ ...t, comments: { nodes: t.comments } })),
    },
  });
  expect(botFindings).toHaveLength(0);

  // Verify `change.thread` events were emitted cleanly with zero token leakage.
  const events = await db.admin<{ machine_id: string; data: { projectId: string; summary: string; data: ChangeThreadEventData } }[]>`
    select machine_id, data from events where team_id = ${a} and type = 'change.thread' order by seq`;
  expect(events).toHaveLength(5);
  expect(events.map((e) => e.data.data.action)).toEqual(["commented", "commented", "commented", "replied", "commented"]);
  expect(events[0]!.machine_id).toBe("m1");
  expect(events[0]!.data.projectId).toBe("p1");
  expect(events[0]!.data.data.commentId).toBe(general.comment.id);
  expect(events[3]!.data.data.threadId).toBe(boLine.thread.id);
  expect(JSON.stringify(events)).not.toContain(adaToken);
});

test("pr_comment with clientRequestId deduplicates sequential and concurrent retries without double-posting or duplicate events, scoped per actor", async () => {
  // 1. Concurrent retries while GitHub POST is in flight -> posts ONCE, emits ONE event, returns identical IDs.
  const gate = Promise.withResolvers<void>();
  restPostHold = () => gate.promise;
  const p1 = ada.call<PrCommentOutput>("pr_comment", { repo: REPO, number: PR_NUM, text: "Idempotent concurrent", clientRequestId: "req-1" });
  const p2 = ada.call<PrCommentOutput>("pr_comment", { repo: REPO, number: PR_NUM, text: "Idempotent concurrent", clientRequestId: "req-1" });
  await Bun.sleep(60);
  gate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1.comment.id).toBe(r2.comment.id);
  expect(r1.thread.id).toBe(r2.thread.id);
  expect(restPosts).toHaveLength(1);

  // 2. Sequential retry with the same clientRequestId -> returns cached result, still only 1 GitHub POST and 1 event.
  const r3 = await ada.call<PrCommentOutput>("pr_comment", { repo: REPO, number: PR_NUM, text: "Idempotent concurrent", clientRequestId: "req-1" });
  expect(r3.comment.id).toBe(r1.comment.id);
  expect(r3.thread.id).toBe(r1.thread.id);
  expect(restPosts).toHaveLength(1);

  const eventsAfterAda = await db.admin`select 1 from events where team_id = ${a} and type = 'change.thread'`;
  expect(eventsAfterAda).toHaveLength(1);

  // 3. Different actor (Bo) reusing "req-1" does NOT collide with Ada's idempotency entry.
  const boRes = await bo.call<PrCommentOutput>("pr_comment", { repo: REPO, number: PR_NUM, text: "Bo separate comment", clientRequestId: "req-1" });
  expect(boRes.comment.id).not.toBe(r1.comment.id);
  expect(restPosts).toHaveLength(2);
  const eventsAfterBo = await db.admin`select 1 from events where team_id = ${a} and type = 'change.thread'`;
  expect(eventsAfterBo).toHaveLength(2);
});

test("pr_thread_resolve resolves and reopens both ways, requires a human with operate, and emits change.thread events", async () => {
  fakeThreads = [
    {
      id: "PRRT_res",
      repo: REPO,
      prNumber: PR_NUM,
      path: "src/a.ts",
      line: 5,
      startLine: null,
      originalLine: 5,
      originalStartLine: null,
      diffSide: "RIGHT",
      isOutdated: false,
      isResolved: false,
      resolvedBy: null,
      comments: [{ id: "PRRC_res", databaseId: 50, body: "Fix this", createdAt: "2031-05-06T01:00:00Z", author: { login: "ada-gh", __typename: "User" } }],
    },
  ];

  // Non-human operate key and read-only human are both refused.
  expect((await botOperate.call<Refused>("pr_thread_resolve", { repo: REPO, number: PR_NUM, thread: "PRRT_res", resolved: true })).refused.code).toBe("forbidden");
  expect((await reader.call<Refused>("pr_thread_resolve", { repo: REPO, number: PR_NUM, thread: "PRRT_res", resolved: true })).refused.code).toBe("forbidden");

  // Connected person resolves using their own token.
  const resolved = await ada.call<PrThreadResolveOutput>("pr_thread_resolve", { repo: REPO, number: PR_NUM, thread: "PRRT_res", resolved: true });
  expect(resolved.thread.resolved).toMatchObject({ by: { person: { personId: "p_234567ab", name: "Ada" } } });
  const resolveCall = graphqlCalls.find((c) => c.query.includes("resolveReviewThread("))!;
  expect(resolveCall.auth).toBe(`Bearer ${adaToken}`);

  // Unconnected person reopens using App token.
  const reopened = await bo.call<PrThreadResolveOutput>("pr_thread_resolve", { repo: REPO, number: PR_NUM, thread: "PRRT_res", resolved: false });
  expect(reopened.thread.resolved).toBeUndefined();
  const reopenCall = graphqlCalls.find((c) => c.query.includes("unresolveReviewThread("))!;
  expect(reopenCall.auth).toStartWith("Bearer ghs_");

  // Unconnected person resolves again -> App token used, resolved.by attributes Bo.
  const boResolved = await bo.call<PrThreadResolveOutput>("pr_thread_resolve", { repo: REPO, number: PR_NUM, thread: "PRRT_res", resolved: true });
  expect(boResolved.thread.resolved).toMatchObject({ by: { person: { personId: "p_234567cd", name: "Bo" } } });

  const events = await db.admin<{ data: { data: ChangeThreadEventData } }[]>`select data from events where team_id = ${a} and type = 'change.thread' order by seq`;
  expect(events.map((e) => e.data.data.action)).toEqual(["resolved", "reopened", "resolved"]);
  expect(events[1]!.data.data.by).toEqual({ person: { personId: "p_234567cd", name: "Bo" } });
});

test("security and validation: cross-repo/cross-PR thread ids, IssueComment ids, read-only callers and bad inputs are rejected before mutating GitHub", async () => {
  fakeThreads = [
    {
      id: "PRRT_other_repo",
      repo: "other/secret",
      prNumber: PR_NUM,
      path: "a.ts",
      line: 1,
      startLine: null,
      originalLine: 1,
      originalStartLine: null,
      diffSide: "RIGHT",
      isOutdated: false,
      isResolved: false,
      resolvedBy: null,
      comments: [],
    },
    {
      id: "PRRT_other_pr",
      repo: REPO,
      prNumber: 99,
      path: "a.ts",
      line: 1,
      startLine: null,
      originalLine: 1,
      originalStartLine: null,
      diffSide: "RIGHT",
      isOutdated: false,
      isResolved: false,
      resolvedBy: null,
      comments: [],
    },
  ];
  fakeIssueComments = [{ id: "IC_general", databaseId: 99, body: "Hi", createdAt: "2031-05-06T01:00:00Z", author: { login: "ada-gh", __typename: "User" } }];

  // Cross-repo and cross-PR replyTo / resolve must fail not_found BEFORE any mutation.
  expect((await ada.call<Refused>("pr_comment", { repo: REPO, number: PR_NUM, replyTo: "PRRT_other_repo", text: "nope" })).refused.code).toBe("not_found");
  expect((await ada.call<Refused>("pr_comment", { repo: REPO, number: PR_NUM, replyTo: "PRRT_other_pr", text: "nope" })).refused.code).toBe("not_found");
  expect((await ada.call<Refused>("pr_thread_resolve", { repo: REPO, number: PR_NUM, thread: "PRRT_other_repo", resolved: true })).refused.code).toBe("not_found");
  expect((await ada.call<Refused>("pr_thread_resolve", { repo: REPO, number: PR_NUM, thread: "PRRT_other_pr", resolved: true })).refused.code).toBe("not_found");

  // IssueComment IDs cannot be replied to or resolved as review threads.
  expect((await ada.call<Refused>("pr_comment", { repo: REPO, number: PR_NUM, replyTo: "IC_general", text: "nope" })).refused.code).toBe("invalid");
  expect((await ada.call<Refused>("pr_thread_resolve", { repo: REPO, number: PR_NUM, thread: "IC_general", resolved: true })).refused.code).toBe("invalid");

  // No mutation GraphQL query was ever sent!
  expect(graphqlCalls.some((c) => c.query.includes("mutation"))).toBe(false);

  // Role and team boundaries.
  expect((await reader.call<Refused>("pr_comment", { repo: REPO, number: PR_NUM, text: "nope" })).refused.code).toBe("forbidden");
  expect((await otherTeam.call<Refused>("pr_comment", { repo: REPO, number: PR_NUM, text: "nope" })).refused.code).toBe("not_found");
  expect((await otherTeam.call<Refused>("pr_thread_resolve", { repo: REPO, number: PR_NUM, thread: "PRRT_other_pr", resolved: true })).refused.code).toBe("not_found");

  // Input validation checks.
  expect((await ada.call<Refused>("pr_comment", { repo: REPO, number: PR_NUM, text: "   " })).refused.code).toBe("invalid");
  expect((await ada.call<Refused>("pr_comment", { repo: REPO, number: PR_NUM, text: "x", replyTo: "PRRT_1", path: "a.ts", line: 1 })).refused.code).toBe("invalid");
  expect((await ada.call<Refused>("pr_comment", { repo: REPO, number: PR_NUM, text: "x", line: 5 })).refused.code).toBe("invalid");
  expect((await ada.call<Refused>("pr_comment", { repo: REPO, number: PR_NUM, text: "x", path: "a.ts" })).refused.code).toBe("invalid");
  expect((await ada.call<Refused>("pr_comment", { repo: REPO, number: PR_NUM, text: "x", path: "a.ts", startLine: 10, line: 5 })).refused.code).toBe("invalid");
  expect((await ada.call<Refused>("pr_comment", { repo: REPO, number: PR_NUM, text: "x", path: "../secret", line: 1 })).refused.code).toBe("invalid");
  expect((await ada.call<Refused>("pr_comment", { repo: REPO, number: 0, text: "x" })).refused.code).toBe("invalid");
});

test("GitHub refusal, rate limit, outage and partial errors return a plain error and NEVER an empty thread list", async () => {
  const threads = defaultThreads(appDeps);

  // 1. 403 refusal
  gh.failNext.push({ status: 403, body: { message: "Resource not accessible by integration" } });
  await expect(listThreads(threads, one.service, a, REPO, PR_NUM)).rejects.toThrow(/refused access/i);

  // 2. 404 not found
  gh.failNext.push({ status: 404, body: { message: "Not Found" } });
  await expect(listThreads(threads, one.service, a, REPO, PR_NUM)).rejects.toThrow(/doesn't know/i);

  // 3. 429 rate limit
  gh.failNext.push({ status: 429, headers: { "retry-after": "60" }, body: { message: "API rate limit exceeded" } });
  await expect(listThreads(threads, one.service, a, REPO, PR_NUM)).rejects.toThrow(/rate limit/i);

  // 4. 500 server error (push enough 500s to exhaust Github client's automatic retries)
  for (let i = 0; i < 5; i++) gh.failNext.push({ status: 500, body: { message: "Internal Server Error" } });
  await expect(listThreads(threads, one.service, a, REPO, PR_NUM)).rejects.toThrow(/couldn't be reached|Internal Server Error/i);
  gh.failNext = [];

  // 5. GraphQL RATE_LIMITED error
  graphqlOverride = (q) => (q.includes("reviewThreads") ? { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] } : undefined);
  await expect(listThreads(threads, one.service, a, REPO, PR_NUM)).rejects.toThrow(/rate limit/i);

  // 6. Partial GraphQL error where reviewThreads is null -> NEVER silently []
  graphqlOverride = (q) =>
    q.includes("reviewThreads") ? { data: { repository: { pullRequest: { reviewThreads: null, comments: { pageInfo: { hasNextPage: false }, nodes: [] } } } } } : undefined;
  await expect(listThreads(threads, one.service, a, REPO, PR_NUM)).rejects.toThrow(/didn't return the threads/i);

  // 7. Through pr_get { threads: true }: threads MUST be omitted (undefined), never [], and githubError MUST be set!
  const got = await ada.call<PrGetOutput>("pr_get", { repo: REPO, number: PR_NUM, threads: true });
  expect(got.threads).toBeUndefined();
  expect(got.githubError).toBeDefined();

  // 8. Unreachable GitHub server -> plain error, never [].
  graphqlOverride = undefined;
  const dead = defaultThreads({ ...appDeps, endpoints: { api: "http://127.0.0.1:1", web: "http://127.0.0.1:1" } });
  await expect(listThreads(dead, one.service, a, REPO, PR_NUM)).rejects.toThrow(/couldn't be reached|couldn't be read/i);
});

test("zero extra GitHub thread calls when threads are not requested (pr_get without threads, pr_list, pr_files, pr_diff)", async () => {
  const withoutThreads = await ada.call<PrGetOutput>("pr_get", { repo: REPO, number: PR_NUM });
  expect(withoutThreads.threads).toBeUndefined();

  const falseThreads = await ada.call<PrGetOutput>("pr_get", { repo: REPO, number: PR_NUM, threads: false });
  expect(falseThreads.threads).toBeUndefined();

  await ada.call<PrListOutput>("pr_list", { projectRef: m1.projectRef });
  await ada.call<PrFilesOutput>("pr_files", { repo: REPO, number: PR_NUM });
  await ada.call<PrDiffOutput>("pr_diff", { repo: REPO, number: PR_NUM });

  expect(graphqlCalls.some((c) => c.query.includes("reviewThreads"))).toBe(false);
});

test("dispatch seam routes C-numbers (isOwn) to the fleetd-stored backend and PR numbers to GitHub", async () => {
  const ownNum = ownNumber(7);
  const calls: string[] = [];
  const fakeOwnThread: ChangeThread = {
    id: "own-thread-1",
    path: "src/own.ts",
    line: 3,
    side: "new",
    comments: [{ id: "own-c-1", by: { person: { personId: "p_234567ab", name: "Ada" } }, at: "2031-05-06T07:08:09.000Z", text: "Stored in fleetd" }],
  };
  const ownBackend: ChangeThreadsBackend = {
    async list(_s, _t, repo, number) {
      calls.push(`list:${repo}:${number}`);
      return [fakeOwnThread];
    },
    async comment(_s, _t, repo, number, _caller, req) {
      calls.push(`comment:${repo}:${number}:${req.text}`);
      return { thread: fakeOwnThread, comment: fakeOwnThread.comments[0]! };
    },
    async resolve(_s, _t, repo, number, _caller, thread, resolved) {
      calls.push(`resolve:${repo}:${number}:${thread}:${resolved}`);
      return { ...fakeOwnThread, ...(resolved ? { resolved: { at: "2031-05-06T07:08:09.000Z", by: { person: { personId: "p_234567ab", name: "Ada" } } } } : {}) };
    },
  };

  // Without `own` wired, C-numbers fail plainly rather than hitting GitHub.
  const withoutOwn = { github: defaultThreads(appDeps).github };
  await expect(listThreads(withoutOwn, one.service, a, REPO, ownNum)).rejects.toThrow(/C7/);
  expect(graphqlCalls).toHaveLength(0);

  // With `own` wired into an instance, pr_get/pr_comment/pr_thread_resolve dispatch C-numbers to `own` and make zero GitHub calls.
  const wired: ChangeThreads = { ...withoutOwn, own: ownBackend };
  const live = await instance(db, "own-seam", {
    clock,
    areas: [githubArea(appDeps, wired), people, tasks, trainArea({ ...TRAIN, threads: wired })],
  });
  try {
    const client = (await githubPerson(db, [live.httpPort], a, "a", "p_234567ab", { name: "Ada", role: "owner", createdMs: NOW })).client;
    await asTeam(a, (tx) => tx`insert into own_changes (repo, number, branch, base, title, created_ms)
      values (${REPO}, ${ownNum}, 'work', 'main', 'Change without a pull request', ${NOW})`);
    const got = await client.call<PrGetOutput>("pr_get", { repo: REPO, number: ownNum, threads: true });
    expect(got.threads).toEqual([fakeOwnThread]);

    const commented = await client.call<PrCommentOutput>("pr_comment", { repo: REPO, number: ownNum, text: "Hello C7" });
    expect(commented.thread.id).toBe("own-thread-1");

    const resolved = await client.call<PrThreadResolveOutput>("pr_thread_resolve", { repo: REPO, number: ownNum, thread: "own-thread-1", resolved: true });
    expect(resolved.thread.resolved).toBeDefined();

    expect(calls).toEqual([
      `list:${REPO}:${ownNum}`,
      `comment:${REPO}:${ownNum}:Hello C7`,
      `resolve:${REPO}:${ownNum}:own-thread-1:true`,
    ]);
    expect(graphqlCalls.some((c) => c.query.includes("reviewThreads"))).toBe(false);
    expect(restPosts).toHaveLength(0);
  } finally {
    await live.stop();
  }
});

test("M1: line comment returned after a creation lookup miss (PRRC_ fallback id) is accepted by both reply and resolve, while cross-PR comments stay rejected", async () => {
  // Simulate recentReviewThreadsQuery returning [] right after line comment creation (read-after-write lag).
  let missRecent = true;
  graphqlOverride = (query) => {
    if (missRecent && query.includes("reviewThreads(last:")) {
      return { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } };
    }
    return undefined;
  };

  const line = await ada.call<PrCommentOutput>("pr_comment", {
    repo: REPO,
    number: PR_NUM,
    path: "src/a.ts",
    line: 4,
    text: "On this line",
  });
  expect(line.thread.id).toStartWith("PRRC_");

  // Even while recentReviewThreadsQuery still returns [], reply and resolve resolve PRRC_ to its owning PRRT_ via full thread scan!
  const reply = await ada.call<PrCommentOutput>("pr_comment", {
    repo: REPO,
    number: PR_NUM,
    replyTo: line.thread.id,
    text: "Follow-up reply",
  });
  expect(reply.thread.id).toStartWith("PRRT_");
  expect(reply.thread.comments.map((c) => c.text)).toEqual(["On this line", "Follow-up reply"]);

  const resolved = await ada.call<PrThreadResolveOutput>("pr_thread_resolve", {
    repo: REPO,
    number: PR_NUM,
    thread: line.thread.id,
    resolved: true,
  });
  expect(resolved.thread.id).toBe(reply.thread.id);
  expect(resolved.thread.resolved?.by).toEqual({ person: { personId: "p_234567ab", name: "Ada" } });

  // A PullRequestReviewComment belonging to another PR must STILL be rejected not_found.
  missRecent = false;
  fakeThreads.push({
    id: "PRRT_other_99",
    repo: REPO,
    prNumber: 99,
    path: "src/a.ts",
    line: 1,
    startLine: null,
    originalLine: 1,
    originalStartLine: null,
    diffSide: "RIGHT",
    isOutdated: false,
    isResolved: false,
    resolvedBy: null,
    comments: [{ id: "PRRC_other_99", databaseId: 9901, body: "Other PR", createdAt: "2031-05-06T01:00:00Z", author: { login: "ada-gh", __typename: "User" } }],
  });
  expect((await ada.call<Refused>("pr_comment", { repo: REPO, number: PR_NUM, replyTo: "PRRC_other_99", text: "nope" })).refused.code).toBe("not_found");
  expect((await ada.call<Refused>("pr_thread_resolve", { repo: REPO, number: PR_NUM, thread: "PRRC_other_99", resolved: true })).refused.code).toBe("not_found");
});

test("M2: refreshing a thread resolved through fleetd's App preserves the exact person and resolution time, while reopening clears it and external resolves omit time", async () => {
  fakeThreads = [
    {
      id: "PRRT_old",
      repo: REPO,
      prNumber: PR_NUM,
      path: "src/a.ts",
      line: 5,
      startLine: null,
      originalLine: 5,
      originalStartLine: null,
      diffSide: "RIGHT",
      isOutdated: false,
      isResolved: false,
      resolvedBy: null,
      comments: [{ id: "PRRC_old", databaseId: 500, body: "Old comment", createdAt: "2031-05-01T00:00:00Z", author: { login: "ada-gh", __typename: "User" } }],
    },
  ];

  // Bo (unconnected, via App) resolves the older thread at NOW (2031-05-06T07:08:09.000Z).
  const resolved = await bo.call<PrThreadResolveOutput>("pr_thread_resolve", {
    repo: REPO,
    number: PR_NUM,
    thread: "PRRT_old",
    resolved: true,
  });
  expect(resolved.thread.resolved).toEqual({
    at: new Date(NOW).toISOString(),
    by: { person: { personId: "p_234567cd", name: "Bo" } },
  });

  // Refresh via pr_get { threads: true }: MUST keep Bo and NOW (not fleetd-dev and not 2031-05-01)!
  const refreshed = await ada.call<PrGetOutput>("pr_get", { repo: REPO, number: PR_NUM, threads: true });
  expect(refreshed.threads![0]!.resolved).toEqual({
    at: new Date(NOW).toISOString(),
    by: { person: { personId: "p_234567cd", name: "Bo" } },
  });

  // Reopen via fleetd clears the recorded resolution.
  await bo.call<PrThreadResolveOutput>("pr_thread_resolve", { repo: REPO, number: PR_NUM, thread: "PRRT_old", resolved: false });
  const afterReopen = await ada.call<PrGetOutput>("pr_get", { repo: REPO, number: PR_NUM, threads: true });
  expect(afterReopen.threads![0]!.resolved).toBeUndefined();

  // If resolved externally on GitHub afterwards, resolved.at is omitted honestly instead of reusing 2031-05-01.
  fakeThreads[0]!.isResolved = true;
  fakeThreads[0]!.resolvedBy = { login: "external-user", __typename: "User" };
  const external = await ada.call<PrGetOutput>("pr_get", { repo: REPO, number: PR_NUM, threads: true });
  expect(external.threads![0]!.resolved).toEqual({ by: { login: "external-user" } });
  expect(external.threads![0]!.resolved?.at).toBeUndefined();
});

test("M3: a bot copying or forging a person's marker is never attributed as that person on pr_get or in openFindings", async () => {
  const joText = formatAppPersonComment({ personId: "p_234567cd", name: "Bo" }, "Update the docs");
  // Bot worker copies Bo's comment through pr_comment (uses formatAgentComment via App).
  const copied = await botOperate.call<PrCommentOutput>("pr_comment", {
    repo: REPO,
    number: PR_NUM,
    path: "src/a.ts",
    line: 8,
    text: joText,
  });
  expect(copied.comment.by).toEqual({ login: "fleetd-dev" });

  // Also inject a third-party bot and a direct raw-forged App comment not posted through pr_comment.
  fakeThreads.push(
    {
      id: "PRRT_other_bot",
      repo: REPO,
      prNumber: PR_NUM,
      path: "src/a.ts",
      line: 9,
      startLine: null,
      originalLine: 9,
      originalStartLine: null,
      diffSide: "RIGHT",
      isOutdated: false,
      isResolved: false,
      resolvedBy: null,
      comments: [{ id: "PRRC_other_bot", databaseId: 701, body: joText, createdAt: "2031-05-06T01:00:00Z", author: { login: "other-app", __typename: "Bot" } }],
    },
    {
      id: "PRRT_forged_app",
      repo: REPO,
      prNumber: PR_NUM,
      path: "src/a.ts",
      line: 10,
      startLine: null,
      originalLine: 10,
      originalStartLine: null,
      diffSide: "RIGHT",
      isOutdated: false,
      isResolved: false,
      resolvedBy: null,
      comments: [{ id: "PRRC_forged_app", databaseId: 702, body: joText, createdAt: "2031-05-06T01:00:00Z", author: { login: "fleetd-dev", __typename: "Bot" } }],
    },
  );

  const got = await ada.call<PrGetOutput>("pr_get", { repo: REPO, number: PR_NUM, threads: true });
  for (const t of got.threads!) {
    expect(t.comments[0]!.by.person).toBeUndefined();
  }

  // None of those 3 threads create a blocking finding in the people gate!
  const appPersonCommentsByPr = await loadAppPersonCommentsForPrs(one.service, a, REPO, [PR_NUM]);
  const findings = readPeople(
    {
      repository: {
        [`p${PR_NUM}`]: {
          author: { login: "fleetd-dev" },
          reviews: { nodes: [] },
          reviewThreads: { nodes: fakeThreads.map((t) => ({ ...t, comments: { nodes: t.comments } })) },
        },
      },
    },
    [PR_NUM],
    { appPersonCommentsByPr },
  ).get(PR_NUM)!;
  expect(findings).toHaveLength(0);
});

test("M4: general pr_comment rejects an ordinary GitHub issue without posting to /issues/{number}/comments", async () => {
  const issueNum = 77;
  // Stand-in only serves GET /repos/acme/app/pulls/5; GET /repos/acme/app/pulls/77 returns 404 (like a GitHub issue).
  const res = await ada.call<Refused>("pr_comment", { repo: REPO, number: issueNum, text: "Should not post to issue" });
  expect(res.refused.code).toBe("not_found");
  expect(restPosts).toHaveLength(0);
});

test("M5: quoting fleetd automation markers in general or line comments succeeds, stays visible on pr_get, and is not dropped", async () => {
  const inlineQuote = await ada.call<PrCommentOutput>("pr_comment", {
    repo: REPO,
    number: PR_NUM,
    text: "The code contains <!-- fleetd:review --> and <!-- fleetd:train -->",
  });
  expect(inlineQuote.comment.text).toContain("<!-- fleetd:review -->");

  const trailingMarker = await ada.call<PrCommentOutput>("pr_comment", {
    repo: REPO,
    number: PR_NUM,
    text: "Trailing marker:\n\n<!-- fleetd:review -->",
  });
  expect(trailingMarker.comment.text).toContain("<!-- fleetd:review -->");

  const appAgentQuote = await botOperate.call<PrCommentOutput>("pr_comment", {
    repo: REPO,
    number: PR_NUM,
    text: "Agent quoting:\n\n<!-- fleetd:review -->",
  });
  expect(appAgentQuote.comment.text).toContain("<!-- fleetd:review -->");

  const lineQuote = await ada.call<PrCommentOutput>("pr_comment", {
    repo: REPO,
    number: PR_NUM,
    path: "src/a.ts",
    line: 4,
    text: "Line quoting <!-- fleetd:review -->",
  });
  expect(lineQuote.comment.text).toContain("<!-- fleetd:review -->");

  const got = await ada.call<PrGetOutput>("pr_get", { repo: REPO, number: PR_NUM, threads: true });
  const ids = got.threads!.map((t) => t.id);
  expect(ids).toContain(inlineQuote.thread.id);
  expect(ids).toContain(trailingMarker.thread.id);
  expect(ids).toContain(appAgentQuote.thread.id);
  expect(ids).toContain(lineQuote.thread.id);
});

test("M6: retrying clientRequestId after a DB commit failure between GitHub write and DB commit reconciles instead of posting twice", async () => {
  // Simulate a real failure on the SECOND insert into github_reads (after the pending row committed and GitHub accepted the POST).
  const realThreads = defaultThreads(appDeps);
  let githubReadInserts = 0;
  let injectedFailure = false;
  const flakyDb = {
    ...one.service.db,
    transaction: <T>(teamId: string, fn: (tx: Parameters<Parameters<typeof one.service.db.transaction>[1]>[0]) => Promise<T>) =>
      one.service.db.transaction(teamId, async (tx) => {
        const wrapped = new Proxy(tx, {
          apply(target, thisArg, args: [TemplateStringsArray, ...unknown[]]) {
            const sql = args[0]?.[0] ?? "";
            if (sql.includes("insert into github_reads") && sql.includes("read_ms")) {
              githubReadInserts++;
              if (githubReadInserts === 2 && !injectedFailure) {
                injectedFailure = true;
                return Promise.reject(new Error("database interrupted"));
              }
            }
            return Reflect.apply(target, thisArg, args);
          },
        });
        return fn(wrapped);
      }),
  };
  const caller = {
    createdAt: new Date(NOW).toISOString(),
    grants: [{ machines: "*" as const, role: "operate" as const }],
    keyId: "k-ada",
    name: "Ada",
    person: { personId: "p_234567ab", name: "Ada" },
    prefix: "fld_test",
    kind: "human" as const,
  };
  const call = {
    team: a,
    caller,
    clock,
    service: { ...one.service, db: flakyDb },
  };

  // 1. First attempt: writes pending, posts to GitHub (restPosts becomes 1), then DB commit of done throws.
  await expect(
    prComment(realThreads, call, { repo: REPO, number: PR_NUM, text: "Crash after GitHub POST", clientRequestId: "crash-1" }),
  ).rejects.toThrow("database interrupted");
  expect(restPosts).toHaveLength(1);

  // 2. Retry with the same clientRequestId: reconciles against GitHub, adopts the posted comment, does NOT post a second time!
  const retry = await prComment(realThreads, call, { repo: REPO, number: PR_NUM, text: "Crash after GitHub POST", clientRequestId: "crash-1" });
  expect(restPosts).toHaveLength(1);
  expect(retry.comment.id).toBe(fakeIssueComments[0]!.id);

  // 3. Third call hits cached done record cleanly.
  const third = await prComment(realThreads, call, { repo: REPO, number: PR_NUM, text: "Crash after GitHub POST", clientRequestId: "crash-1" });
  expect(third.comment.id).toBe(retry.comment.id);
  expect(restPosts).toHaveLength(1);
});

test("M7: reply always includes the newly confirmed comment in thread.comments even when the follow-up read returns stale data", async () => {
  fakeThreads = [
    {
      id: "PRRT_stale",
      repo: REPO,
      prNumber: PR_NUM,
      path: "src/a.ts",
      line: 3,
      startLine: null,
      originalLine: 3,
      originalStartLine: null,
      diffSide: "RIGHT",
      isOutdated: false,
      isResolved: false,
      resolvedBy: null,
      comments: [{ id: "PRRC_first", databaseId: 800, body: "First", createdAt: "2031-05-06T01:00:00Z", author: { login: "ada-gh", __typename: "User" } }],
    },
  ];
  // Force node(id: $threadId) to keep returning only the first comment even after the reply mutation succeeded.
  graphqlOverride = (query, variables) => {
    if (query.includes("node(id: $threadId)") && variables.threadId === "PRRT_stale") {
      return {
        data: {
          node: {
            ...threadPayload(fakeThreads[0]!),
            comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [fakeThreads[0]!.comments[0]!] },
          },
        },
      };
    }
    return undefined;
  };

  const replied = await ada.call<PrCommentOutput>("pr_comment", {
    repo: REPO,
    number: PR_NUM,
    replyTo: "PRRT_stale",
    text: "Confirmed reply",
  });
  expect(replied.thread.comments.map((c) => c.id)).toEqual(["PRRC_first", replied.comment.id]);
});

test("M8: valid Git paths with leading or trailing spaces are preserved verbatim on both write and read", async () => {
  const spacedPath = " a.ts";
  const created = await ada.call<PrCommentOutput>("pr_comment", {
    repo: REPO,
    number: PR_NUM,
    path: spacedPath,
    line: 4,
    text: "Leading space filename",
  });
  expect(restPosts[0]!.body.path).toBe(spacedPath);
  expect(created.thread.path).toBe(spacedPath);

  const got = await ada.call<PrGetOutput>("pr_get", { repo: REPO, number: PR_NUM, threads: true });
  expect(got.threads!.find((t) => t.id === created.thread.id)!.path).toBe(spacedPath);
});

test("reconciling a connected human's retried pr_comment never claims an external GitHub user's or ghost's matching comment", async () => {
  // An unconnected external user ("bob") and a deleted account (author: null) both posted "LGTM" seconds before Ada's attempt.
  fakeIssueComments = [
    {
      id: "IC_external_bob",
      databaseId: 910,
      body: "LGTM",
      createdAt: new Date(NOW - 10_000).toISOString(),
      author: { login: "bob", __typename: "User" },
    },
    {
      id: "IC_deleted_ghost",
      databaseId: 911,
      body: "LGTM",
      createdAt: new Date(NOW - 5_000).toISOString(),
      author: null,
    },
  ];
  // Attempt 1 fails with a transient 502 on GitHub before posting, leaving status: "pending".
  restPostFail = 502;
  const failed = await ada.call<Refused>("pr_comment", { repo: REPO, number: PR_NUM, text: "LGTM", clientRequestId: "ext-collision-1" });
  expect(failed.refused.code).toBe("failed");
  expect(restPosts).toHaveLength(0);

  // Retry must reject bob's and ghost's comments and actually post Ada's own comment.
  const retried = await ada.call<PrCommentOutput>("pr_comment", { repo: REPO, number: PR_NUM, text: "LGTM", clientRequestId: "ext-collision-1" });
  expect(restPosts).toHaveLength(1);
  expect(retried.comment.id).not.toBe("IC_external_bob");
  expect(retried.comment.id).not.toBe("IC_deleted_ghost");
  expect(retried.comment.by).toEqual({ person: { personId: "p_234567ab", name: "Ada" } });
});

test("self-hosted GitHub CLI login (byLogin) reconciles a retried keyed pr_comment after a lost DB commit without double-posting", async () => {
  const posted: { id: number; node_id: string; body: string; created_at: string; user: { login: string; type: string } }[] = [];
  let insertCount = 0;
  let injected = false;
  const realDb = one.service.db;
  const flakyDb: typeof realDb = {
    ...realDb,
    transaction: (teamId, fn) =>
      realDb.transaction(teamId, (tx) => {
        const wrapped = new Proxy(tx, {
          apply(target, thisArg, args) {
            const strings = args[0] as TemplateStringsArray | undefined;
            if (strings && Array.isArray(strings)) {
              const sql = strings.join("?");
              if (sql.includes("insert into github_reads") && sql.includes("read_ms")) {
                insertCount++;
                if (insertCount === 2 && !injected) {
                  injected = true;
                  return Promise.reject(new Error("database interrupted"));
                }
              }
            }
            return Reflect.apply(target, thisArg, args);
          },
        });
        return fn(wrapped);
      }),
  };
  const cliGithub = {
    rest: async (method: string, _path: string, opts?: { body?: { body?: string } }) => {
      if (method === "GET") return { number: PR_NUM };
      const id = 950 + posted.length;
      const item = {
        id,
        node_id: `IC_cli_${id}`,
        body: opts?.body?.body ?? "",
        created_at: new Date(NOW).toISOString(),
        user: { login: "selfhosted-user", type: "User" },
      };
      posted.push(item);
      return item;
    },
    graphql: async () => ({
      repository: {
        pullRequest: {
          reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          comments: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: posted.map((c) => ({
              id: c.node_id,
              databaseId: c.id,
              body: c.body,
              createdAt: c.created_at,
              author: { login: c.user.login, __typename: "User" },
            })),
          },
        },
      },
    }),
  };
  const cliThreads: ChangeThreads = {
    github: githubThreads({
      endpoints: appDeps.endpoints,
      sealing,
      login: {
        over: async () => ({ github: cliGithub as never, auth: { bearer: "gh-cli" }, byLogin: true }),
        missing: async () => undefined,
        repoList: async () => ({ ok: true as const, repos: [], owners: [] }),
        create: async () => {
          throw new Error("unused");
        },
      },
    }),
  };
  const caller = {
    createdAt: new Date(NOW).toISOString(),
    grants: [{ machines: "*" as const, role: "operate" as const }],
    keyId: "k-cli-writer",
    name: "Writer",
    prefix: "fld_test",
  };
  const call = { team: a, caller, clock, service: { ...one.service, db: flakyDb } };

  await expect(
    prComment(cliThreads, call, { repo: REPO, number: PR_NUM, text: "Self-hosted hello", clientRequestId: "cli-retry-1" }),
  ).rejects.toThrow("database interrupted");
  expect(posted).toHaveLength(1);

  const retried = await prComment(cliThreads, call, { repo: REPO, number: PR_NUM, text: "Self-hosted hello", clientRequestId: "cli-retry-1" });
  expect(posted).toHaveLength(1);
  expect(retried.comment.id).toBe("IC_cli_950");
});

test("retrying a transiently failed keyed pr_comment never claims a comment already owned by an earlier completed request", async () => {
  // 1. First request "done-1" posts "Done" cleanly.
  const r1 = await ada.call<PrCommentOutput>("pr_comment", { repo: REPO, number: PR_NUM, text: "Done", clientRequestId: "done-1" });
  expect(restPosts).toHaveLength(1);

  // 2. A distinct request "done-2" with the same text fails with a transient 502 before GitHub accepts it.
  restPostFail = 502;
  const failed = await ada.call<Refused>("pr_comment", { repo: REPO, number: PR_NUM, text: "Done", clientRequestId: "done-2" });
  expect(failed.refused.code).toBe("failed");
  expect(restPosts).toHaveLength(1);

  // 3. Retrying "done-2" excludes r1's comment ID during reconciliation and posts a second distinct comment.
  const r2 = await ada.call<PrCommentOutput>("pr_comment", { repo: REPO, number: PR_NUM, text: "Done", clientRequestId: "done-2" });
  expect(restPosts).toHaveLength(2);
  expect(r2.comment.id).not.toBe(r1.comment.id);
});
