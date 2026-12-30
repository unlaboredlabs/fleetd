// Whether a repo's changes can land without pull requests (fleetd/hub/train/how_lands), from what GitHub answers the
// team's App (src/train/how_lands_reads.ts) as a local stand-in gives it. A rule fleetd doesn't know, and a read that
// fails, never count as "nothing in the way".
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { PrGetOutput } from "fleetd/contracts";
import { landingNotes, lookAt, otherHost } from "fleetd/hub/train/how_lands";
import type { Service } from "../../src/area.ts";
import { Conditional, Github, GithubError, Tally } from "../../src/github/client.ts";
import { UNREAD_WORKFLOW } from "../../src/train/host.ts";
import { choice, howLands } from "../../src/train/how_lands.ts";
import { landingReads } from "../../src/train/how_lands_reads.ts";
import { database, key, mcpClient } from "../harness.ts";
import { World } from "./landing_world.ts";

const service = {} as Service;
const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };
const REPO = "acme/web";
const PUSH = "on: [push, pull_request]\njobs:\n  test:\n    runs-on: x\n    steps: []\n";
const PR_ONLY = "on:\n  pull_request:\n  push:\n    branches: [main]\njobs:\n  test:\n    runs-on: x\n    steps: []\n";

type Classic = Record<string, boolean>;
/** What the stand-in says of the repo; a number for a read is the status it is refused with. */
let said: { archived: boolean; push?: boolean; main: unknown[] | number; land: unknown[] | number; bypass: Record<number, string | number>; classic: Classic | null; canPush: boolean; forbidden?: boolean; reviews?: number; signed?: boolean; noRef?: boolean; refusal?: string };
let host: { files: [string, string][]; required: string[]; incomplete?: boolean; disabled?: string[] };
const asked: string[] = [];
let server: ReturnType<typeof Bun.serve>;
beforeEach(() => {
  asked.length = 0;
  said = { archived: false, main: [], land: [], bypass: {}, classic: null, canPush: true };
  host = { files: [[".github/workflows/ci.yml", PUSH]], required: [], disabled: [] };
});
beforeAll(() => {
  const answer = (what: unknown) => (typeof what === "number" ? Response.json({ message: said.refusal ?? "Not now" }, { status: what }) : Response.json(what));
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname);
      asked.push(`${request.method} ${path}`);
      if (path === "/graphql") {
        const { query } = await request.json() as { query: string };
        const errors = said.forbidden ? [{ type: "FORBIDDEN", message: "Resource not accessible by integration", path: ["repository", "ref", "branchProtectionRule"] }] : [];
        const refUpdateRule = said.classic || !said.canPush || said.signed !== undefined || said.reviews !== undefined ? {
          viewerCanPush: said.canPush,
          ...(query.includes("requiredApprovingReviewCount") && { requiredApprovingReviewCount: said.reviews ?? 0 }),
          ...(query.includes("requiresSignatures") && { requiresSignatures: said.signed ?? false }),
        } : null;
        const branchProtectionRule = said.classic && { requiresDeployments: false, ...said.classic };
        return answer({ data: { repository: { ref: said.noRef ? null : { branchProtectionRule, refUpdateRule } } }, errors });
      }
      if (path === `/repos/${REPO}`) return answer({ default_branch: "main", archived: said.archived, permissions: { push: said.push } });
      if (path === `/repos/${REPO}/rules/branches/main`) return answer(said.main);
      if (path === `/repos/${REPO}/rules/branches/fleetd/land/1`) return answer(said.land);
      const set = said.bypass[Number(path.split("/").at(-1))];
      return answer(typeof set === "string" ? { current_user_can_bypass: set } : (set ?? 404));
    },
  });
});
afterAll(() => server.stop(true));

const reads = landingReads(
  {
    workflowFiles: async () => host.files,
    ciRules: async () => ({ workflows: false, disabled: host.disabled }),
    required: async (_service: Service, _team: string, _repo: string, _base: string, fresh?: boolean) => ({ names: host.required, complete: fresh && !host.incomplete }),
  } as unknown as Parameters<typeof landingReads>[0],
  async () => ({
    github: new Github({ api: server.url.origin, web: server.url.origin }, { clock, sleep: async () => {}, team: "t1", kept: new Conditional(), tally: new Tally(() => {}) }),
    auth: { bearer: "ghs_one" },
  }),
);
const look = async () => lookAt(REPO, await reads.facts(service, "t1", REPO));
const why = async () => (await look()).cant?.why;
const rule = (type: string, id = 7) => ({ type, ruleset_id: id, ruleset_source_type: "Repository", ruleset_source: REPO });

test("a repo with no rule in the way can, and is only read", async () => {
  said.main = ["deletion", "non_fast_forward", "required_status_checks", "required_linear_history"].map((t) => rule(t));
  host.required = ["test"];
  expect(await look()).toEqual({ prOnly: [], checks: true });
  expect(asked.filter((a) => !a.startsWith("GET ") && a !== "POST /graphql")).toEqual([]);
});

test("a rule that only a pull request meets keeps the repo on them, with the page it is changed on", async () => {
  said.main = [rule("pull_request")];
  said.bypass = { 7: "never" };
  expect((await look()).cant).toEqual({
    why: "rule_needs_pr",
    line: "GitHub's rules for main only accept pull requests. An admin of the repo can change that on GitHub.",
    url: `https://github.com/${REPO}/settings/rules/7`,
  });
  // Around it for a pull request's merge alone is not around it for a push.
  said.bypass = { 7: "pull_requests_only" };
  expect(await why()).toBe("rule_needs_pr");
  for (const around of ["always", "exempt"]) {
    said.bypass = { 7: around };
    expect(await why()).toBeUndefined();
  }
  // A set the App may not read is one it isn't let around.
  for (const status of [403, 404]) {
    said.bypass = { 7: status };
    expect(await why()).toBe("rule_needs_pr");
  }
});

test("an organization's rule links to the organization's page", async () => {
  said.main = [{ type: "pull_request", ruleset_id: 9, ruleset_source_type: "Organization", ruleset_source: "acme" }];
  expect((await look()).cant?.url).toBe("https://github.com/organizations/acme/settings/rules/9");
});

test("classic protection counts as the rules do", async () => {
  said.classic = { requiresApprovingReviews: true };
  expect((await look()).cant).toMatchObject({ why: "rule_needs_pr", url: `https://github.com/${REPO}/settings/branches` });
  said.classic = { lockBranch: true };
  expect(await why()).toBe("no_push");
  said.classic = { requiresApprovingReviews: false };
  expect(await why()).toBeUndefined();
  said.canPush = false;
  expect(await why()).toBe("no_push");
  [said.canPush, said.classic] = [true, { requiresCommitSignatures: true }];
  expect((await look()).cant).toMatchObject({ why: "other_rule", line: expect.stringContaining("Require signed commits") });
  said.classic = { requiresDeployments: true };
  expect((await look()).cant?.line).toContain("Require deployments");
});

test("when the App cannot read classic protection, the update rule still identifies required PRs and signatures", async () => {
  said.forbidden = true;
  said.canPush = false;
  said.reviews = 1;
  expect(await why()).toBe("rule_needs_pr");
  said.reviews = 0;
  expect(await why()).toBe("no_push");
  said.canPush = true;
  said.signed = true;
  expect((await look()).cant).toMatchObject({ why: "other_rule", line: expect.stringContaining("Require signed commits") });
});

test("permission to push cannot clear an unread deployment requirement", async () => {
  said.forbidden = true;
  said.signed = false;
  expect(await why()).toBe("rules_unread");
  // Both fields null with an error is not proof of an unprotected branch.
  said.signed = undefined;
  await expect(look()).rejects.toThrow();
});

test("a refused push counts even without classic protection", async () => {
  said.canPush = false;
  expect(await why()).toBe("no_push");
  said.canPush = true;
  said.push = false;
  expect(await why()).toBe("no_push");
});

test("a missing base, incomplete requirements or unread workflows cannot clear a repo", async () => {
  said.noRef = true;
  await expect(look()).rejects.toThrow();
  said.noRef = false;
  host.incomplete = true;
  await expect(look()).rejects.toThrow();
  host.incomplete = false;
  host.disabled = undefined;
  await expect(look()).rejects.toThrow();
  host.disabled = [];
  host.files = [[".github/workflows/ci.yml", UNREAD_WORKFLOW]];
  await expect(look()).rejects.toThrow();
  host.disabled = [".github/workflows/ci.yml"];
  expect((await look()).checks).toBe(false);
});

test("a branch the app may not push, a rule fleetd doesn't know and an archived repo keep it on pull requests", async () => {
  said.main = [rule("update")];
  expect(await why()).toBe("no_push");
  said.main = [rule("a_rule_of_next_year")];
  expect((await look()).cant).toMatchObject({ why: "other_rule", line: expect.stringContaining("a_rule_of_next_year") });
  said.main = [rule("merge_queue")];
  expect((await look()).cant?.line).toContain("Require merge queue");
  [said.main, said.land] = [[], [rule("creation")]];
  expect((await look()).cant).toMatchObject({ why: "no_push", line: expect.stringContaining("fleetd/land/**: Restrict creations") });
  said.land = [rule("a_rule_of_next_year")];
  expect(await why()).toBe("no_push");
  [said.land, said.archived] = [[], true];
  expect((await look()).cant).toMatchObject({ why: "no_push", line: expect.stringContaining("archived") });
});

test("checks that start only on pull requests keep it on them, unless they are switched off", async () => {
  host.files = [[".github/workflows/ci.yml", PR_ONLY]];
  expect(await look()).toEqual({ cant: { why: "checks_dont_start", line: "This repo's checks start only on pull requests. They also need to start on pushes to fleetd/land/**." }, prOnly: ["ci.yml"], checks: false });
  host.required = ["test"];
  expect((await look()).cant?.line).toBe("test starts only on pull requests. It also needs to start on pushes to fleetd/land/**.");
  host.files = [[".github/workflows/ci.yml", PR_ONLY.replace("branches: [main]", 'branches: [main, "fleetd/land/**"]')]];
  expect(await look()).toEqual({ prOnly: [], checks: true });
  // Another workflow of pull requests alone, which nothing requires, is a note.
  host.required = [];
  host.files = [[".github/workflows/ci.yml", PUSH], [".github/workflows/label.yml", PR_ONLY.replace("test:", "label:")]];
  expect(landingNotes(await look(), true)).toEqual(["In this repo every change is checked before it lands.", "Only pull requests start these workflows, so they won't run here: label.yml."]);
  // Switched off it checks nothing, and then nothing does.
  [host.files, host.disabled] = [[[".github/workflows/ci.yml", PR_ONLY]], [".github/workflows/ci.yml"]];
  expect(landingNotes(await look(), false)).toEqual(["fleetd found no checks in this repo, so review alone decides."]);
  host.required = ["fleetd/train"];
  expect((await look()).checks).toBe(false);
});

test("a read that fails is thrown, never taken for no rule; a plan without rules has none", async () => {
  said.main = 500;
  await expect(look()).rejects.toThrow();
  said.main = 403;
  await expect(look()).rejects.toThrow();
  said.refusal = "Upgrade to GitHub Pro or make this repository public to enable this feature.";
  expect(await why()).toBeUndefined();
  [said.main, said.land, said.refusal] = [[], 500, undefined];
  await expect(look()).rejects.toThrow();
  [said.main, said.land, said.bypass] = [[rule("pull_request")], [], { 7: 500 }];
  await expect(look()).rejects.toThrow();
});

test("a repo on another host isn't offered it", () => {
  expect(otherHost("git.cafe/acme/web").cant).toEqual({ why: "host", line: "GitCafe: fleetd can't yet make sure that only it writes the main branch there." });
});

for (const when of ["before review", "in CI", "just before merging", "at the final push"] as const) {
  test(`a new GitHub rule ${when} holds direct changes, tells the lead once and clears automatically`, async () => {
    const db = await database();
    const w = await World.make(db, { checkMs: 60_000 });
    try {
      const t = w.teamId;
      await db.admin`insert into repo_landing (team_id, repo, how) values (${t}, ${REPO}, 'fleetd')`;
      choice(w.service).reads = reads;
      const start = await w.host.tip("main");
      await w.write("agent-a", { a: "one" });
      const id = await w.direct("agent-a", "Add a");
      if (when !== "before review") await w.until(async () => (await w.change(id)).state === "ci");
      if (when === "in CI") {
        for (const check of w.host.checks.values()) check.doneMs += 5 * 60_000;
      }
      if (when === "at the final push") {
        w.onCall = (at) => {
          if (at !== "before updateRefs") return;
          said.main = [rule("pull_request")];
          throw new GithubError("Changes must be made through a pull request.", 200, "graphql_refused");
        };
      } else if (when === "just before merging") {
        w.onCall = (at) => {
          if (at === "after checks") said.main = [rule("pull_request")];
        };
      } else said.main = [rule("pull_request")];
      // Keep the real lead notices in the inbox. This world has no running lead to receive them.
      const keepNotices = async () => { await db.admin`update jobs set due_at = 'infinity' where team_id = ${t} and kind = 'leads.wake_flush'`; };
      const end = w.now() + 3 * 60_000;
      await w.until(async () => w.now() >= end, keepNotices);
      const reason = "GitHub's rules for main only accept pull requests.";
      const change = await w.change(id);
      expect(change.lastError).toContain(reason);
      const [team] = await db.admin`select name from teams where team_id = ${t}`;
      const reader = await mcpClient([w.httpPort], team.name, await key(db, t, "shipping", { role: "read" }));
      const shipping = async () => (await reader.call<PrGetOutput>("pr_get", { repo: REPO, number: change.prNumber })).pr.queue;
      const held = await shipping();
      expect(held).toMatchObject({ state: when === "before review" ? "queued" : "ready", length: 0, heldFor: "rules", reason: (await look()).cant!.line });
      expect(held?.position).toBeUndefined();
      expect(held?.canMerge).toBeUndefined();
      expect(await w.host.tip("main")).toBe(start);
      if (when === "before review") expect(w.host.checks.size).toBe(0);
      // A second direct change waits on the same rule. A PR can pass both.
      await w.write("agent-b", { b: "two" });
      const second = await w.direct("agent-b", "Add b");
      await w.write("agent-c", { c: "three" });
      const pr = await w.pr("agent-c", "Add c");
      await w.until(async () => (await w.change(pr)).state === "merged", keepNotices);
      expect((await w.change(second)).lastError).toContain(reason);
      expect(await w.host.git("log", "--format=%s", start + "..main")).not.toContain("C1");
      expect(await w.service.db.transaction(t, (tx) => howLands(tx, REPO))).toBe("fleetd");
      const notices = await db.admin`select 1 from lead_triggers where team_id = ${t} and position(${reason} in trigger ->> 'text') > 0`;
      expect(notices).toHaveLength(1);
      expect(w.told).toEqual([]);
      w.onCall = undefined;
      said.main = [];
      await w.until(async () => (await w.change(id)).state === "ci");
      const resumed = await shipping();
      expect(resumed?.state).toBe("ci");
      expect(resumed?.heldFor).toBeUndefined();
      expect(resumed?.reason).toBeUndefined();
      await w.until(async () => (await w.records()).every((c) => c.state === "merged"));
      expect(w.host.pulls.size).toBe(1);
    } finally {
      await w.stop();
      await db.drop();
    }
  }, 60_000);
}
