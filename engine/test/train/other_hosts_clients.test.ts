// The train over fleetd's own GitCafe and Origin clients, as the package has them, with only what each host answers
// stood in for: what those clients leave out of an answer, or how they say no, isn't what a stand-in for a client says.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { gitcafe } from "fleetd/hosts/gitcafe";
import { origin } from "fleetd/hosts/origin";
import type { CheckRun } from "fleetd/hub/train/checks";
import { access, type HostClient, type OtherHostId } from "../../src/hosts/index.ts";
import type { Instance } from "../../src/instance.ts";
import { rerequests } from "../../src/train/asked.ts";
import type { Pull } from "../../src/train/host.ts";
import { setBase } from "../../src/train/main_ci.ts";
import { withoutCi } from "../../src/train/no_ci.ts";
import { OTHER_HOSTS } from "../../src/train/other_hosts.ts";
import { askAgain, wontRerun } from "../../src/train/rerun.ts";
import { team, type TestDb, stopCluster, startOne } from "../harness.ts";

const [TIP, HEAD] = ["b", "a"].map((c) => c.repeat(40)) as [string, string];
const STAMP = "2026-01-01T00:00:00Z";
const ID = Date.parse(STAMP);
const PULL: Pull = { number: 1, state: "open", merged: false, draft: false, title: "PR 1", mergeable_state: "clean", created_at: STAMP, head: { ref: "one", sha: HEAD, repo: null }, base: { ref: "main" } };

let db: TestDb;
let one: Instance;
let teams = 0;
beforeAll(async () => {
  ({ db, one } = await startOne());
});
afterAll(() => stopCluster(db, one));

/** What the host has: files on every commit, the check on the head, a path that fails, and its answer to a re-run. */
type There = { files?: Record<string, string>; check?: "cancelled"; group?: boolean; fails?: string; rerun?: number | "none" };
type Answer = { status: number; body: unknown };
const ok = (body: unknown): Answer => ({ status: 200, body });
const NOT_FOUND: Answer = { status: 404, body: {} };

const RUN = { id: "actwfrun_1", createdAt: STAMP, headOid: HEAD, status: "completed", conclusion: "cancelled", event: "push", workflowPath: "ci.yml", workflowName: "CI", ref: "refs/heads/one" };
function cafe(there: There, path: string, q: URLSearchParams): Answer {
  const at = q.get("oid") ?? TIP;
  const page = (items: unknown[], more = {}) => ok({ items, next: null, ...more });
  const commit = { oid: at, tree: "c".repeat(40), parents: [], parentCount: 0, time: 1, summary: "one", author: { name: "Kim" } };
  if (path === "/rulesets/evaluate") return ok({ branch: q.get("branch"), context: "pull_request", bypassed: false, rules: [] });
  if (path === "/commit") return ok(commit);
  if (path === "/commits") return page([commit]);
  if (path === "/refs") return page([{ name: "main", oid: TIP }]);
  if (path === "/blob") {
    const content = there.files?.[q.get("path")!];
    return content === undefined ? NOT_FOUND : ok({ commit: at, path: q.get("path"), binary: false, content });
  }
  if (path === "/tree") {
    const dir = q.get("path") ? `${q.get("path")}/` : "";
    const names = Object.keys(there.files ?? {}).filter((f) => f.startsWith(dir)).map((f) => f.slice(dir.length));
    return dir && names.length === 0 ? NOT_FOUND : page(names.map((name) => ({ name: name.split("/")[0], kind: name.includes("/") ? "tree" : "blob" })), { oid: at });
  }
  if (path === "/actions/runs") return page([RUN]);
  if (path === `/actions/runs/${RUN.id}`) return ok({ run: RUN, jobs: [] });
  const checked = /^\/commits\/(\w+)\/checks$/.exec(path)?.[1];
  if (checked) {
    const items = checked === HEAD && there.check ? [{ id: "1", name: "CI", provider: "gitcafe", status: "completed", conclusion: there.check, detailsUrl: null, runId: RUN.id }] : [];
    return page(items, { commitOid: checked, summary: { state: items.length > 0 ? "failure" : "none", total: items.length }, unstarted: [] });
  }
  throw new Error(`the stand-in for GitCafe's API has no ${path}`);
}

const actor = { app: { id: "ci" } };
const suite = { sha: HEAD, id: "suite", key: "ci", actor };
const checkRun = { sha: HEAD, id: "check", key: "tests", checkSuite: suite, actor, status: "completed", conclusion: "cancelled", externalUpdatedAt: STAMP, isRerequestable: true };
function theirs(there: There, path: string, q: URLSearchParams): Answer {
  if (path === "") return ok({ fullName: "acme/web", defaultBranch: "main", allowMergeCommit: true, allowSquashMerge: true });
  if (path === "/rulesets") {
    const rule = { ruleType: "require_status_checks", parameters: { requiredChecks: [{ actorKind: "app", actorId: "ci", groupKey: "ci" }] } };
    return ok({ rulesets: there.group ? [{ name: "main", kind: "merge_branch", enforcement: "active", includedRefNames: ["~ALL"], rules: [rule] }] : [] });
  }
  if (path === "/git/ref/heads/main") return ok({ ref: "refs/heads/main", object: { type: "commit", sha: TIP } });
  if (path === "/contents") {
    const text = there.files?.[q.get("path")!];
    return text === undefined ? NOT_FOUND : ok({ path: q.get("path"), type: "file", encoding: "base64", content: Buffer.from(text).toString("base64"), size: String(text.length) });
  }
  if (path === "/commits") return ok({ commits: [{ sha: TIP, parents: [], commit: { message: "one", committer: { name: "Kim", date: STAMP } } }] });
  if (path === "/check-runs/check") return ok(checkRun);
  const [, checked, what] = /^\/commits\/(\w+)\/(check-runs|check-suites)$/.exec(path) ?? [];
  const has = checked === HEAD && there.check !== undefined;
  if (what === "check-runs") return ok({ checkRuns: has ? [checkRun] : [] });
  if (what === "check-suites") return ok({ checkSuites: has ? [suite] : [] });
  throw new Error(`the stand-in for Origin's API has no ${path}`);
}

const HOSTS = {
  gitcafe: { repo: "git.cafe/acme/web", root: "/api/repos/acme/web", get: cafe, rules: "/rulesets/evaluate", workflow: { ".github/workflows/ci.yml": "on: pull_request\njobs:\n  ci:\n    steps:\n      - run: true\n" } },
  origin: { repo: "origin.cursor.com/acme/web", root: "/v1/origin/repos/acme/web", get: theirs, rules: "/rulesets", workflow: { "origin.ci.ts": "export default {};\n" } },
} as const;

/** A new workspace connected to `id`, over fleetd's own client; `posts` is each write the host was sent. */
async function connect(id: OtherHostId, there: There) {
  const host = HOSTS[id];
  const { service } = one;
  const t = await team(db, `${id}${++teams}`);
  const posts: string[] = [];
  const call = async (method: string, path: string): Promise<Answer> => {
    const url = new URL(path, "https://host.test");
    const at = url.pathname.slice(host.root.length).replace(/\/$/, "");
    if (at === there.fails) return { status: 500, body: {} };
    if (method === "GET") return host.get(there, at, url.searchParams);
    posts.push(at);
    if (there.rerun === "none") throw new Error("the connection closed");
    return { status: there.rerun!, body: {} };
  };
  const client: HostClient = id === "gitcafe" ? gitcafe(call) : origin(Object.assign(call, { appId: "fleetd", rerequests: rerequests(service, t) }));
  access(service).hosts = { open: async () => client };
  await service.db.transaction(t, (tx) => setBase(tx, host.repo, "main"));
  const checks = async (base?: string) => (await OTHER_HOSTS.train.checks(service, t, host.repo, HEAD, base)).runs;
  return {
    repo: host.repo, client, posts, checks,
    noCi: () => withoutCi(OTHER_HOSTS.train, service, t, host.repo, PULL, []),
    ask: (red: CheckRun[], runs: CheckRun[]) => askAgain(OTHER_HOSTS.train, service, t, host.repo, red, runs, () => {}),
    wont: (red: CheckRun[]) => service.db.transaction(t, (tx) => wontRerun(tx, host.repo, red)),
    kept: async () => (await db.admin<{ did: string }[]>`select did from train_watch_checks where team_id = ${t} order by did`).map((r) => r.did),
  };
}

for (const id of ["gitcafe", "origin"] as const) {
  test(`${id}: a PR has no CI only where the host's own answers, all of them, say so`, async () => {
    expect(await (await connect(id, {})).noCi()).toBe(true);
    // It has a workflow, a check is there, or something about it couldn't be read.
    expect(await (await connect(id, { files: HOSTS[id].workflow })).noCi()).toBe(false);
    expect(await (await connect(id, { check: "cancelled" })).noCi()).toBe(false);
    expect(await (await connect(id, { fails: HOSTS[id].rules })).noCi()).toBe(false);
    for (const part of [{ requiredComplete: false }, { unread: ["a rule"] }]) {
      const { client, noCi, repo } = await connect(id, {});
      const whole = await client.ciConfig(repo, "main");
      client.ciConfig = async () => ({ ...whole, requiredComplete: part.requiredComplete ?? true, rules: { ...whole.rules, unread: part.unread ?? [] } });
      expect(await noCi()).toBe(false);
    }
  });

  test(`${id}: a cancelled check the host refuses to run again stays cancelled, for its writer`, async () => {
    const k = await connect(id, { check: "cancelled", rerun: 403 });
    const red = await k.checks();
    expect(red.map((r) => [r.id, r.status, r.conclusion])).toEqual([[ID, "completed", "cancelled"]]);
    expect(await k.ask(red, red)).toMatchObject({ unknown: true, now: false });
    expect(k.posts).toHaveLength(1);
    const after = await k.checks();
    expect(after.map((r) => [r.status, r.conclusion])).toEqual([["completed", "cancelled"]]);
    expect(await k.wont(after)).toEqual(after);
    expect(await k.kept()).toEqual(["refused"]);
    // The refusal stands: it isn't asked twice.
    await k.ask(after, after);
    expect(k.posts).toHaveLength(1);
  });

  for (const rerun of [500, 202, "none"] as const) {
    test(`${id}: one whose re-run was asked for and answered ${rerun} is waited for: it may have started`, async () => {
      const k = await connect(id, { check: "cancelled", rerun });
      const red = await k.checks();
      await k.ask(red, red);
      expect((await k.checks()).map((r) => [r.status, r.conclusion])).toEqual([["in_progress", null]]);
      expect(await k.wont(red)).toEqual([]);
      expect(await k.kept()).toContain("asked");
    });
  }
}

test("origin: a required group's cancelled check that is refused is kept under neither name", async () => {
  const k = await connect("origin", { check: "cancelled", group: true, rerun: 403 });
  const runs = await k.checks("main");
  expect(runs.map((r) => r.name)).toEqual(["app/ci/ci/tests", "app/ci/ci"]);
  await k.ask([runs[1]!], runs);
  expect((await k.checks("main")).map((r) => [r.status, r.conclusion])).toEqual([["completed", "cancelled"], ["completed", "cancelled"]]);
  expect(await k.kept()).toEqual(["refused"]);
});
