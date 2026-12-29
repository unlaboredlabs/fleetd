// A PR that would undo work already on its base (the hub's train/reverts.ts): its rules held to the hub's own cases,
// and the check against a local GitHub stand-in as each team's App, on either instance: a PR that puts files back to
// an older version of its base names the commits it undoes, unless it says it reverts them; GitHub refusing or not
// answering skips the check; one team's token is refused on another team's repo. At the review gate, a queued Change
// whose head undoes its base's work never reaches review: it needs a rebase, and its author is told why and how.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Change } from "fleetd/contracts";
import { Github } from "../../src/github/index.ts";
import type { Instance } from "../../src/instance.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { revertsGithub } from "../../src/train/github.ts";
import { HOST, REVIEW_TASKS } from "../../src/train/host.ts";
import { undoesBase } from "../../src/train/reverts.ts";
import type { AfterDeps } from "../../src/train/watched.ts";
import { AREAS, database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";
import { drain, waiting } from "./standin.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let server: ReturnType<typeof Bun.serve>;
const seen: string[] = [];
const sha = (c: string, n: number) => `${c}${String(n).padStart(39, "0")}`;
const date = (s: number) => new Date(s * 1000).toISOString();

/** What the train's other reads answer: each PR open at head a…9, its diff one line. */
const messages: { team: string; taskId: string; text: string }[] = [];
const diff = "diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
const deps: TrainDeps = {
  host: HOST,
  github: {
    ...waiting,
    pull: async (_s, _t, repo, n) => ({ number: n, state: "open", merged: false, draft: false, title: "Tidy the parser", head: { ref: `b${n}`, sha: sha("a", n), repo: { full_name: repo } }, base: { ref: "main" } }),
    diff: async () => diff,
  },
  reviewers: { ...REVIEW_TASKS, message: async (_s, t, _r, taskId, text) => void messages.push({ team: t, taskId, text }) },
};
const at: Record<string, { projectRef: { machineId: string; projectId: string }; author: string }> = {};

beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  const after: AfterDeps = {
    github: { defaultBranch: async () => "main", checkRuns: async () => [], shaRunEvents: async () => [], rerunJob: async () => {}, rerunFailedJobs: async () => {}, jobLog: async () => "", scheduledRuns: async () => [], runJobs: async () => [], commitsSince: async () => ({ commits: [], total: 0 }), mergedPulls: async () => [], mergedBy: async () => undefined },
    settings: async () => ({ fastChecks: [], afterMerge: [] }),
    reverts: github(),
  };
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps, after) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  for (const t of [a, b]) {
    const p = await project(db, t, "m1", "p1");
    await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is done.", pointers: [], constraints: [], doneWhen: ["It ships"] } }}::jsonb where team_id = ${t}`;
    const author = (await tasks(one.service.db, clock).create(t, { projectRef: p.projectRef, workstreamId: p.workstreamId, title: "Write it", kind: "write", prompt: "Write." })).taskId;
    at[t] = { projectRef: p.projectRef, author };
  }
  // Team a's App ("Bearer a") is installed on acme/web, team b's ("Bearer b") on beta/api, whose PR says it reverts.
  // A token on the other team's repo is refused as GitHub refuses an installation the repo isn't in.
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const who = request.headers.get("authorization");
      const body = request.method === "POST" ? await request.text() : "";
      seen.push(`${who} ${request.method} ${url.pathname}`);
      if (who !== "Bearer a" && who !== "Bearer b") return Response.json({ message: "Bad credentials" }, { status: 401 });
      const own = who === "Bearer a" ? "/repos/acme/web/" : "/repos/beta/api/";
      if (url.pathname.startsWith("/repos/") && !url.pathname.startsWith(own)) return Response.json({ message: "Not Found" }, { status: 404 });
      if (url.pathname.endsWith("/pulls/9")) {
        return Response.json({ number: 9, title: "Tidy the parser", body: who === "Bearer b" ? "Reverts #12: it broke the build." : null, base: { ref: "main" } });
      }
      if (url.pathname.includes("/compare/")) {
        return Response.json({
          base_commit: { sha: sha("B", 1) },
          merge_base_commit: { commit: { committer: { date: date(25) } } },
          files: [
            { filename: "src/a.ts", status: "modified", sha: "b1" },
            { filename: "src/b.ts", status: "modified", sha: "nb" },
            { filename: "src/c.ts", previous_filename: "src/old.ts", status: "renamed", sha: "cc" },
          ],
        });
      }
      if (url.pathname === "/graphql") {
        const { variables } = JSON.parse(body) as { variables: Record<string, string> };
        // Each path asked of the base's commit, as the hub's query asks it.
        expect(variables.at).toBe(sha("B", 1));
        const history = (path: string) =>
          path === "src/a.ts"
            ? [node("c3", "Speed up the parser", 30, "b3"), node("c2", "Fix the parser's edge case", 20, "b2"), node("c1", "Add the parser", 10, "b1")]
            : [node("c9", "Something else", 30, `x-${path}`)];
        const object: Record<string, unknown> = {};
        for (const [k, path] of Object.entries(variables)) if (/^p\d+$/.test(k)) object[`f${k.slice(1)}`] = { nodes: history(path) };
        return Response.json({ data: { repository: { object } } });
      }
      if (url.pathname.endsWith("/commits/c3")) return Response.json({ files: [{ filename: "src/a.ts", status: "modified" }] });
      if (url.pathname.endsWith("/commits/c2")) return Response.json({ files: [{ filename: "src/a.ts", status: "modified" }, { filename: "src/z.ts", status: "modified" }] });
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  });
});
afterAll(async () => {
  server.stop(true);
  await stopCluster(db, one, two);
});

const node = (oid: string, headline: string, at: number, blob: string) => ({ oid, messageHeadline: headline, committedDate: date(at), file: { oid: blob } });
/** GitHub through the stand-in, as each team's own App: the team's token, never another's. The server is read at each call. */
function github() {
  return revertsGithub(async (_s, t) => {
    const endpoint = `http://127.0.0.1:${server.port}`;
    return { github: new Github({ api: endpoint, web: endpoint }, { clock, sleep: async () => {} }), auth: { bearer: t === a ? "a" : "b" } };
  });
}
const change = { changeId: "X1", repo: "acme/web", prNumber: 9, headSha: sha("a", 9) };

test("a PR that says it reverts named work goes on after one read; a team's token is refused on another team's repo", async () => {
  const before = seen.length;
  expect(await undoesBase(one.service, b, { ...change, repo: "beta/api" }, github())).toBeUndefined();
  expect(seen.slice(before)).toEqual(["Bearer b GET /repos/beta/api/pulls/9"]);
  // Team b's token on team a's repo: GitHub's refusal, so nothing of acme/web is read, and the check is skipped.
  const next = seen.length;
  expect(await undoesBase(one.service, b, change, github())).toBeUndefined();
  expect(seen.slice(next)).toEqual(["Bearer b GET /repos/acme/web/pulls/9"]);
  const refused = await github().pull(one.service, b, "acme/web", 9).catch((e: Error) => e.message);
  expect(refused).toBe("GitHub refused (404): Not Found");
});

/** Every train job made due now, run on both instances until none is due (at most 20 rounds). */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await db.admin`update jobs set due_at = now(), leased_until = null where kind like 'train.%' and due_at > now()`;
    await drain([one, two]);
    const [left] = await db.admin<{ n: string }[]>`select count(*) as n from jobs where kind like 'train.%' and due_at <= now() and (leased_until is null or leased_until < now())`;
    if (Number(left?.n) === 0) return;
  }
  throw new Error("train jobs were still due after 20 rounds");
}
const changeOf = async (t: string, id: string) => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${t} and n = ${Number(id.slice(1))}`)[0]!.data;

test("at the gate, a head that undoes its base's work never reaches review: it needs a rebase and its author is told", async () => {
  const x = await enqueue(deps, one.service, a, at[a]!.projectRef, { prUrl: "https://github.com/acme/web/pull/9", taskId: at[a]!.author });
  await settle();
  const parked = await changeOf(a, x.changeId);
  expect(parked).toMatchObject({ state: "needs_rebase", headSha: sha("a", 9), lastError: "would undo 2 commits of main: rebuild it on origin/main" });
  expect(parked.patchId).toBeUndefined();
  // No reviewer for it, and its event says why.
  expect(await db.admin`select 1 from review_tasks where team_id = ${a} and change_id = ${x.changeId}`).toEqual([]);
  const [event] = await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${a} and type = 'change.needs_rebase'`;
  expect(event?.summary).toBe(`${x.changeId} needs a rebase: would undo 2 commits of main: rebuild it on origin/main`);
  // Its author hears the hub's words: what is wrong, the files and commits, and how to rebuild the branch.
  const told = messages.filter((m) => m.team === a && m.taskId === at[a]!.author).map((m) => m.text);
  expect(told).toHaveLength(1);
  expect(told[0]).toContain("it would undo 2 commits of main: rebuild it on origin/main");
  expect(told[0]).toContain("- src/a.ts (undoes c3, c2)");
  expect(told[0]).toContain("Rebuild your branch on origin/main and re-apply only your own changes");
});
