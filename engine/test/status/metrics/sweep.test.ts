import { afterAll, beforeAll, expect, test } from "bun:test";
import type { GhRunner } from "fleetd/hub/metrics/github";
import type { SessionCall, SessionOutput } from "fleetd/shared/sessions";
import type { Instance } from "../../../src/instance.ts";
import type { Hosts } from "../../../src/status/metrics/hosts.ts";
import { STEP_KIND, sweeps } from "../../../src/status/metrics/sweep.ts";
import { UPKEEP_KIND } from "../../../src/status/metrics/upkeep.ts";
import { instance, key, mcpClient, noExtraBot, project, startPair, stopCluster, team, type TestDb } from "../../harness.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const START = Date.UTC(2031, 4, 6, 12, 0, 0);
let now = START;
const clock = { now: () => now };
const iso = (ms: number) => new Date(ms).toISOString();
const sha = (c: string) => c.repeat(40);

let db: TestDb;
let one: Instance;
let two: Instance;
let ports: number[];

/** What the stand-ins were asked, across both instances. */
const asked: string[] = [];

/** A repo on the stand-in GitHub: its merged PRs, its default branch's commits and its PRs' reviews. */
type Repo = { merged: unknown[]; commits: unknown[]; acts: unknown[] };
const repos = new Map<string, Repo>();
/** The teams whose GitHub App is installed (on every repo). */
const installed = new Set<string>();
/** Each machine's checkouts (project → origin) and landed logs. */
const checkouts = new Map<string, string>();
const logs = new Map<string, unknown[]>();

/** Repos whose reads GitHub refuses. */
const failing = new Set<string>();

const page = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });

/** The stand-in GitHub, as `gh api` answers the hub's GitHubSource. */
function fakeGh(): GhRunner {
  return {
    async run(args) {
      const out = (v: unknown) => ({ exitCode: 0, stdout: JSON.stringify(v), stderr: "" });
      if (args[1] !== "graphql") {
        asked.push(`rest ${args[1]}`);
        return out({ default_branch: "main" });
      }
      const fields = new Map<string, string>();
      for (let i = 2; i < args.length; i += 2) {
        const f = args[i + 1] as string;
        fields.set(f.slice(0, f.indexOf("=")), f.slice(f.indexOf("=") + 1));
      }
      const name = `${fields.get("owner")}/${fields.get("name")}`;
      if (failing.has(name)) throw new Error("GitHub refused (502): Bad gateway");
      const repo = repos.get(name) as Repo;
      const query = fields.get("query") as string;
      if (query.includes("states: MERGED")) {
        asked.push("merged");
        return out({ data: { repository: { pullRequests: page(repo.merged) } } });
      }
      if (query.includes("history(")) {
        asked.push("commits");
        return out({ data: { repository: { ref: { target: { history: page(repo.commits) } } } } });
      }
      asked.push("acts");
      return out({ data: { repository: { pullRequests: page(repo.acts) } } });
    },
  };
}

const HOSTS: Hosts = {
  github: async (_service, team) => (installed.has(team) ? fakeGh() : undefined),
  can: async () => true,
  async read(_service, _team, machineId, call: SessionCall): Promise<SessionOutput> {
    asked.push(`${machineId} ${call.op}`);
    if (call.op === "repo_inspect") return { kind: "repo_facts", exists: true, isGit: true, remote: checkouts.get(call.path) as string, defaultBranch: "main" };
    if (call.op === "landed_log") return { kind: "landed_log", read: "x", commits: (logs.get(call.projectId) ?? []) as never };
    throw new Error(`no ${call.op} here`);
  },
};

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
  ports = [one.httpPort, two.httpPort];
  sweeps(one.service).hosts = HOSTS;
  sweeps(two.service).hosts = HOSTS;
});
afterAll(() => stopCluster(db, one, two));

/** Rounds of jobs on both instances at once, until the team's sweep chain has ended. Each round waits for its runs. */
async function rounds(t: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    await Promise.all([one.jobs(), two.jobs()]);
    if ((await db.admin`select 1 from jobs where team_id = ${t} and kind = ${STEP_KIND}`).length === 0) return;
  }
  throw new Error("the sweep's chain didn't end");
}

/** Runs the team's loop job and the sweep's chain it starts, on both instances at once. */
async function tick(t: string): Promise<void> {
  await db.admin`update jobs set due_at = now() where team_id = ${t} and kind = ${UPKEEP_KIND}`;
  await rounds(t);
}

/** Starts a sweep chain of the team as its tick does, and runs it out. */
async function sweep(t: string): Promise<void> {
  await db.admin`insert into jobs (team_id, kind, data, due_at) values (${t}, ${STEP_KIND}, ${{ repos: 0, origins: 0, calls: 0 }}::jsonb, now())`;
  await rounds(t);
}

const merges = (t: string) =>
  db.admin<{ unit_key: string; route: string; skip_why: string | null; src: string }[]>`
    select unit_key, route, skip_why, src from metric_merges where team_id = ${t} order by unit_key`;
const repoRow = (t: string, repo: string) =>
  db.admin<{ last_error: string | null; last_ok_ms: string | null; default_branch: string | null }[]>`
    select last_error, last_ok_ms, default_branch from metric_repos where team_id = ${t} and repo = ${repo}`;

const user = (login: string) => ({ __typename: "User", login });

test("a project's origin is learned from its node, and its repo is read once while both instances run the loop", async () => {
  const a = await team(db, "sweep-a");
  installed.add(a);
  await project(db, a, "m1", "p1");
  checkouts.set("/work/p1", "git@github.com:Acme/Web.git");
  repos.set("acme/web", {
    merged: [
      {
        number: 21, title: "Add the sweep", url: "https://github.com/acme/web/pull/21", body: "", createdAt: iso(now - 2 * DAY), updatedAt: iso(now - DAY),
        mergedAt: iso(now - DAY), baseRefName: "main", headRefName: "feature", additions: 10, deletions: 2,
        headRepository: { nameWithOwner: "acme/web", defaultBranchRef: { name: "main" } }, author: user("alice"), mergedBy: user("alice"), mergeCommit: { oid: sha("c") },
      },
    ],
    commits: [
      { oid: sha("c"), committedDate: iso(now - DAY), messageHeadline: "Merge #21", parents: { nodes: [{ oid: sha("b") }] }, author: { name: "alice" }, associatedPullRequests: { nodes: [{ number: 21, merged: true }] } },
      { oid: sha("b"), committedDate: iso(now - 2 * DAY), messageHeadline: "Fix the build", parents: { nodes: [{ oid: sha("9") }] }, author: { name: "alice" }, associatedPullRequests: { nodes: [] } },
      { oid: sha("9"), committedDate: iso(now - 3 * DAY), messageHeadline: "Old", parents: { nodes: [] }, author: { name: "alice" }, associatedPullRequests: { nodes: [{ number: 20, merged: true }] } },
    ],
    acts: [
      {
        number: 21, headRefName: "feature", additions: 10, deletions: 2, updatedAt: iso(now - DAY),
        reviews: { nodes: [{ databaseId: 7, submittedAt: iso(now - DAY - HOUR), body: "LGTM", author: user("alice") }, { databaseId: 8, submittedAt: iso(now - DAY), body: "", author: { __typename: "Bot", login: "ci" } }] },
        comments: { nodes: [] },
      },
    ],
  });
  // The first metrics read adds the team's loop, and asks for its repos.
  const reader = await mcpClient(ports, "sweep-a", await key(db, a, "reader", { role: "read" }));
  await reader.call("metrics_get", { since: iso(now - 7 * DAY), tz: "UTC" });
  asked.length = 0;
  await tick(a);
  // Its node was asked once, and GitHub read once: the lease kept the other instance's pass out.
  expect(asked.filter((x) => x === "m1 repo_inspect")).toEqual(["m1 repo_inspect"]);
  expect(asked.filter((x) => x === "rest repos/acme/web")).toEqual(["rest repos/acme/web"]);
  expect(await merges(a)).toEqual([
    { unit_key: `commit:${sha("b")}`, route: "direct", skip_why: null, src: "host" },
    { unit_key: "pr:21", route: "outside", skip_why: null, src: "host" },
  ]);
  expect(await db.admin`select kind, key_id, outside from metric_touches where team_id = ${a} order by kind`).toEqual([
    { kind: "host.review", key_id: "alice", outside: "1" },
    { kind: "merge.by_hand", key_id: "alice", outside: "1" },
  ]);
  expect(await repoRow(a, "github.com/acme/web")).toEqual([{ last_error: null, last_ok_ms: String(now), default_branch: "main" }]);
  // Read again a minute on: nothing is due, so GitHub isn't asked.
  now += 60_000;
  asked.length = 0;
  await tick(a);
  expect(asked).toEqual([]);
  // A read asks for it, and the next pass a minute on reads it again.
  await reader.call("metrics_get", { since: iso(now - 7 * DAY), tz: "UTC" });
  now += 60_000;
  await tick(a);
  expect(asked.filter((x) => x === "rest repos/acme/web")).toEqual(["rest repos/acme/web"]);
  const out = await reader.call<{ coverage: { repos: { repo: string; host: string; lastRead?: string }[] }; merges: unknown[] }>("metrics_get", { since: iso(now - 7 * DAY), tz: "UTC" });
  expect(out.coverage.repos).toEqual([expect.objectContaining({ repo: "github.com/acme/web", host: "github", lastRead: iso(now) })]);
  expect(out.merges.length).toBe(2);
});

test("a team with no GitHub App on the repo is told so in the coverage, and another team's App reads nothing of it", async () => {
  const b = await team(db, "sweep-no-app");
  await noExtraBot(db, b);
  await db.admin`insert into metric_repos (team_id, repo, host) values (${b}, 'github.com/acme/web', 'github')`;
  asked.length = 0;
  await sweep(b);
  expect(asked).toEqual([]);
  expect((await repoRow(b, "github.com/acme/web"))[0]?.last_error).toBe("the workspace's GitHub App isn't installed on this repository");
  const reader = await mcpClient(ports, "sweep-no-app", await key(db, b, "reader", { role: "read" }));
  const out = await reader.call<{ coverage: { stale: { repo: string; since: string; reason: string }[] }; merges: unknown[] }>("metrics_get", { since: iso(now - 7 * DAY), tz: "UTC" });
  expect(out.coverage.stale).toEqual([{ repo: "github.com/acme/web", since: iso(now), reason: "GitHub not read yet: the workspace's GitHub App isn't installed on this repository" }]);
  // Team sweep-a's rows on the same repo are its own.
  expect(out.merges).toEqual([]);
});
