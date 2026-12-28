// GitHub is asked again only for what a webhook said changed (src/github/told.ts): what one instance read answers the
// other's next looks, a delivery makes the next one read, and a lost one is caught up with after five minutes, avoiding
// wasting the hourly API quota on unchanged PRs. Signed deliveries to the real webhook, and a stand-in GitHub counting
// what it is asked.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Deps } from "../../src/github/app.ts";
import { githubArea } from "../../src/github/area.ts";
import { Conditional, Github } from "../../src/github/client.ts";
import type { Sealing } from "../../src/github/sealing.ts";
import { forget, KEPT_MS, keep, LAG_MS, listAgain, pullAt, takeList, UNTOLD_MS } from "../../src/github/told.ts";
import type { Instance } from "../../src/instance.ts";
import { trainGithub } from "../../src/train/github.ts";
import { requiredOf } from "../../src/train/host.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { BASE_DOMAIN, database, instance, type TestDb, team } from "../harness.ts";
import { bound, type StandIn, standIn, deliverWebhook } from "./standin.ts";

const sealing: Sealing = { seal, open };
const REPO = "Acme/Web";
const sha = (c: string) => c.repeat(40);
const time = { ms: Date.UTC(2031, 4, 6, 7, 8, 9) };
const clock = { now: () => time.ms };

let db: TestDb;
let app: StandIn;
let one: Instance;
let two: Instance;
let server: ReturnType<typeof Bun.serve>;

/** The PR as GitHub has it, and each question it was asked (method and path, the query out). */
let pull: Record<string, unknown>;
let asked: string[] = [];
/** Each instance's own memory for conditional requests, as each host has: none shared. */
const github = trainGithub(async () => ({ github: new Github({ api: server.url.origin, web: server.url.origin }, { clock, kept: new Conditional() }), auth: { bearer: "standin" } }));

beforeAll(async () => {
  db = await database();
  app = standIn();
  const deps: Deps = { endpoints: { api: app.url, web: app.url }, sealing, sleep: async () => {}, app: app.app };
  one = await instance(db, "one", { clock, areas: [githubArea(deps)] });
  two = await instance(db, "two", { clock, areas: [githubArea(deps)] });
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname.replace(`/repos/${REPO}`, "");
      asked.push(`${request.method} ${path}`);
      if (path === "/graphql") {
        const { variables } = (await request.json()) as { variables: { at: string } };
        const file = (name: string, more: object = {}) => ({ name, type: "blob", mode: 0o100644, object: { text: `on: ${name}`, isTruncated: false }, ...more });
        const entries = [file("ci.yml"), file("deploy.yaml"), file("README.md"), file("link.yml", { mode: 0o120000 }), file("huge.yml", { object: { text: "on: pu", isTruncated: true } }), { name: "old", type: "tree", mode: 0o40000 }];
        return Response.json({ data: { repository: { object: variables.at === "main:.github/workflows" ? { entries } : null } } });
      }
      if (path === "/pulls/7") return Response.json(pull);
      if (path.startsWith("/compare/")) return Response.json({ merge_base_commit: { sha: sha("a") }, commits: [{ sha: sha("b") }], total_commits: 1 });
      if (path === "/rules/branches/main") return Response.json([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "check" }] } }]);
      if (path === "/branches/main/protection/required_status_checks") return Response.json({ message: "Branch not protected" }, { status: 404 });
      return Response.json({});
    },
  });
});
afterAll(async () => {
  await Promise.all([one.stop(), two.stop()]);
  app.stop();
  server.stop(true);
  await db.drop();
});

/** A delivery on the repository, signed as GitHub signs it. */
async function deliver(event: string, payload: object): Promise<void> {
  const r = await deliverWebhook(one.httpPort, event, { ...payload, installation: { id: 21 }, repository: { full_name: REPO } }, app.sign);
  expect(r.status).toBe(204);
}

/** A team with a train on the repository, whose webhook has spoken of it. */
async function trained(name: string): Promise<string> {
  const id = await team(db, name);
  await bound(db.admin, id, { id: 21, account: "acme" });
  await db.admin`insert into trains (team_id, repo, machine_id, project_id, watch_since_ms) values (${id}, ${REPO.toLowerCase()}, 'm', 'p', 0)`;
  await deliver("check_suite", { action: "completed" });
  time.ms += LAG_MS;
  pull = { number: 7, state: "open", merged: false, draft: false, mergeable: true, mergeable_state: "clean", head: { ref: "b7", sha: sha("1"), repo: { full_name: REPO, private: true } }, base: { ref: "main", sha: sha("0"), repo: { default_branch: "main" } }, labels: [{ name: "hold", color: "red" }], user: { login: "octo" } };
  asked = [];
  return id;
}
/** What `work` asked of GitHub. */
async function asks(work: () => Promise<unknown>): Promise<string[]> {
  const from = asked.length;
  await work();
  return asked.slice(from);
}
const look = (t: string, inst = one, how: { head?: string; fresh?: boolean } = {}) => pullAt(github, inst.service, t, REPO, 7, how);

test("a PR nothing happened to is read once for every instance's looks, and again once a webhook, the service's own change or five minutes say it may have moved", async () => {
  const t = await trained("quiet");
  expect(await asks(() => look(t))).toEqual(["GET /pulls/7"]);
  // 20 looks, 15 s apart but for the limit of five minutes, on both instances: none of them asks GitHub.
  expect(await asks(async () => {
    for (let i = 0; i < 19; i++) {
      time.ms += 15_000;
      const seen = await look(t, i % 2 ? one : two, { head: sha("1") });
      expect(seen).toMatchObject({ number: 7, state: "open", mergeable_state: "clean", head: { ref: "b7", sha: sha("1"), repo: { full_name: REPO } }, base: { ref: "main", repo: { default_branch: "main" } }, labels: [{ name: "hold" }] });
    }
  })).toEqual([]);
  // A webhook may be lost: five minutes after it was read, it is read again.
  time.ms += 15_000;
  expect(await asks(() => look(t))).toEqual(["GET /pulls/7"]);
  // A push: the next look has the new head. GitHub may still answer from before it, so the seconds after read again.
  pull = { ...pull, head: { ref: "b7", sha: sha("2") } };
  time.ms += 15_000;
  await deliver("pull_request", { action: "synchronize", pull_request: { number: 7 } });
  expect((await look(t, two)).head.sha).toBe(sha("2"));
  expect(await asks(() => look(t))).toEqual(["GET /pulls/7"]);
  time.ms += LAG_MS;
  expect(await asks(() => look(t))).toEqual(["GET /pulls/7"]);
  expect(await asks(() => look(t))).toEqual([]);
  // A caller that knows of another head, or asks for it fresh, is never answered with what was kept.
  expect(await asks(() => look(t, one, { head: sha("3") }))).toEqual(["GET /pulls/7"]);
  expect(await asks(() => look(t, one, { fresh: true }))).toEqual(["GET /pulls/7"]);
  // The service's own label, before any webhook of it.
  time.ms += LAG_MS;
  await github.addLabel(one.service, t, REPO, 7, "fleetd-ci");
  expect(await asks(() => look(t, two))).toEqual(["GET /pulls/7"]);
  time.ms += LAG_MS;
  await look(t);
  // Another PR merged: this one's base moved, and it may conflict now.
  await deliver("pull_request", { action: "closed", pull_request: { number: 8, merged: true } });
  expect(await asks(() => look(t))).toEqual(["GET /pulls/7"]);
});

test("a PR that closed, or whose merge GitHub is still working out, isn't kept; nor is anything of a repo no webhook spoke of", async () => {
  const t = await trained("moving");
  pull = { ...pull, mergeable: null, mergeable_state: "unknown" };
  expect(await asks(async () => [await look(t), await look(t)])).toHaveLength(2);
  pull = { ...pull, mergeable: true };
  await look(t);
  pull = { ...pull, state: "closed", merged: true };
  // A read that finds it merged leaves nothing of it open behind.
  await look(t, one, { fresh: true });
  expect((await look(t, two)).merged).toBe(true);
  const silent = await team(db, "silent");
  pull = { ...pull, state: "open", merged: false };
  expect(await asks(async () => [await look(silent), await look(silent)])).toHaveLength(2);
});

test("a repo's PRs are listed again once one changed, by one instance at a time, and five minutes on when nothing was told", async () => {
  const t = await trained("lists");
  const take = (inst = one, force = false) => inst.service.db.transaction(t, (tx) => takeList(tx, REPO, "open", time.ms, 60_000, force));
  expect((await Promise.all([take(one), take(two)])).filter(Boolean)).toHaveLength(1);
  time.ms += 60_000;
  expect(await take()).toBe(false);
  await deliver("pull_request", { action: "opened", pull_request: { number: 9 } });
  expect(await take(two)).toBe(true);
  expect(await take()).toBe(false);
  // What it was read for didn't end: due again a minute on, told of or not.
  time.ms += 60_000;
  expect(await take()).toBe(true);
  await one.service.db.transaction(t, (tx) => listAgain(tx, REPO, "open"));
  time.ms += 60_000;
  expect(await take()).toBe(true);
  time.ms += 60_000;
  expect(await take()).toBe(false);
  // A writer's end reads now; a silent webhook is caught up with.
  expect(await take(one, true)).toBe(true);
  time.ms += UNTOLD_MS;
  expect(await take()).toBe(true);
});

test("a commit's workflow files are one call with their texts, not one for each file", async () => {
  const t = await trained("workflows");
  let files: [string, string][] = [];
  expect(await asks(async () => (files = await github.workflowFiles(one.service, t, REPO, "main")))).toEqual(["POST /graphql"]);
  const at = Object.fromEntries(files);
  expect(Object.keys(at)).toEqual([".github/workflows/ci.yml", ".github/workflows/deploy.yaml", ".github/workflows/huge.yml"]);
  expect(at[".github/workflows/ci.yml"]).toBe("on: ci.yml");
  // One GitHub cut short is never read as what it says so far.
  expect(at[".github/workflows/huge.yml"]).not.toContain("on: pu");
  expect(await github.workflowFiles(one.service, t, REPO, sha("9"))).toEqual([]);
});

test("two commits are compared once for every instance; a branch, which moves, each time", async () => {
  const t = await trained("compare");
  expect(await asks(async () => {
    expect(await github.range(one.service, t, REPO, sha("a"), sha("b"))).toEqual({ base: sha("a"), commits: [sha("b")] });
    expect(await github.contains(two.service, t, REPO, sha("a"), sha("b"))).toBe(true);
    expect(await github.range(two.service, t, REPO, sha("a"), sha("b"))).toEqual({ base: sha("a"), commits: [sha("b")] });
  })).toHaveLength(1);
  expect(await asks(async () => [await github.range(one.service, t, REPO, "main", sha("b")), await github.range(one.service, t, REPO, "main", sha("b"))])).toHaveLength(2);
});

test("the checks a base requires are read once in ten minutes for every instance, and again once a merge was refused", async () => {
  const t = await trained("required");
  const read = (inst = one) => github.required(inst.service, t, REPO, "main");
  expect(await asks(async () => {
    for (const inst of [one, two, one, two]) expect(await read(inst)).toEqual({ names: ["check"], complete: true });
  })).toHaveLength(2);
  await one.service.db.transaction(t, (tx) => forget(tx, REPO, requiredOf("main")));
  expect(await asks(() => read(two))).toHaveLength(2);
  time.ms += 10 * 60_000;
  expect(await asks(() => read())).toHaveLength(2);
});

test("an answer is kept without waiting for another one of the repo being kept meanwhile, both last kept over a day ago, and older ones still go", async () => {
  const t = await team(db, "kept-at-once");
  const on = <T>(run: Parameters<typeof one.service.db.transaction<T>>[1]) => one.service.db.transaction(t, run);
  await on(async (tx) => {
    for (const subject of ["first", "second", "third"]) await keep(tx, "acme/web", subject, time.ms - KEPT_MS - 1, { old: subject });
  });
  await on(async (tx) => {
    // `keep` of the first, its row written and the old ones not dropped yet.
    await tx`update github_reads set read_ms = ${time.ms}, data = '{"new":"first"}' where repo = 'acme/web' and subject = 'first'`;
    // Were the second to wait for the first here, and the first then for the second, neither would end.
    await two.service.db.transaction(t, async (other) => {
      await other`set local lock_timeout = '2s'`;
      await keep(other, "acme/web", "second", time.ms, { new: "second" });
    });
  });
  const rows = await db.admin`select subject, data from github_reads where team_id = ${t} order by subject`;
  expect([...rows].map((r) => [r.subject, r.data])).toEqual([["first", { new: "first" }], ["second", { new: "second" }]]);
});
