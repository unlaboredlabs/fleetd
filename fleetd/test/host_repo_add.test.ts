// Adding a repo that lives on GitCafe or Origin: read through the workspace's own app there, cloned with its token,
// and refused in a line a person can act on. The app itself is stood in for (test/host_apps.test.ts has the hosts).
import { expect, test } from "bun:test";
import { wire } from "../src/hub/host_apps/clients.ts";
import { HostAppError, hostApps } from "../src/hub/host_apps/index.ts";
import { ON_GITHUB } from "../src/hub/host_apps/rules.ts";
import { events } from "../src/hub/store/events.ts";
import * as repos from "../src/hub/repos/store.ts";
import { gh, node, settle } from "./project-kit.ts";
import { key, kit } from "./work-kit.ts";

const admin = key("admin");
const WEB = "git.cafe/acme/web";
const ORIGIN = "origin.cursor.com/acme/web";
const SHA = "a".repeat(40);

async function workspace(connected: boolean, refused?: string, target = WEB) {
  const k = kit();
  gh(k, {});
  const facts = { ok: { kind: "repo_facts" as const, exists: true, isGit: true, remote: `https://${target}.git`, defaultBranch: "main", workflowFiles: [] } };
  const machine = await node(k, ["repos", "folder_make", "git_hosts", "order_env"], (call) => {
    if (call.op === "repo_clone") return refused === undefined ? facts : { err: { code: "invalid", message: refused } };
    return call.op === "repo_inspect" && call.path === "/work/web" ? facts : undefined;
  });
  const answers: Record<string, unknown> = {
    "/v1/origin/repos/acme/web": { fullName: "acme/web", defaultBranch: "main", allowMergeCommit: true, allowSquashMerge: true },
    "/v1/origin/repos/acme/web/rulesets": { rulesets: [] },
    "/api/repos/acme/web/": { id: "r1", owner: "acme", name: "web", visibility: "private", description: null, version: 1, defaultBranch: "main", parent: null },
    "/api/repos/acme/web/github/mode": { mirror: null },
    "/api/repos/acme/web/rulesets/evaluate?branch=main": { branch: "main", context: "pull_request", bypassed: false, rules: [] },
  };
  Object.assign(hostApps(k.hub), {
    connected: (host: string) => (connected && host === (target === WEB ? "gitcafe" : "origin") ? { host, appId: "app_1", installationId: "inst_1", account: "acme", facts: { state: "connected" } } : undefined),
    repoCheck: async (repo: string) => {
      if (connected && repo === target) return { repo, url: `https://${repo}`, private: true };
      if (repo === "git.cafe/acme/mirror") throw new HostAppError(ON_GITHUB, "invalid");
      if (!connected || repo.startsWith("origin.")) throw new HostAppError(`This workspace isn't connected to ${repo.startsWith("origin.") ? "Origin" : "GitCafe"}.`, "not_found");
      throw new HostAppError(`fleetd's app on GitCafe doesn't reach ${repo}: add the repo to its installation on GitCafe`);
    },
    tokenFor: async () => ({ token: "t", expiresMs: 1e15 }),
    ownToken: async () => ({ token: "t", expiresMs: 1e15 }),
    send: async (_host: string, _method: string, path: string) => {
      if (path.startsWith("/api/repos/acme/web/commit?")) return { status: 200, body: { oid: SHA, tree: SHA, parents: [], parentCount: 0, time: 1, summary: "First", author: { name: "Ann" } } };
      if (path === `/api/repos/acme/web/tree?oid=${SHA}`) return { status: 200, body: { oid: SHA, items: [], next: null } };
      return path in answers ? { status: 200, body: answers[path] } : { status: 404, body: { message: "Not found" } };
    },
  });
  wire(k.hub);
  const refusal = async (tool: string, input: unknown) => {
    const out = await k.call(admin, tool, input);
    if (!("error" in out) || out.error.kind !== "tool") throw new Error(`expected a refusal: ${JSON.stringify(out)}`);
    return out.error.error.toJSON() as { code: string; message: string; fix?: string };
  };
  return { ...k, machine, answers, refusal };
}

test("a GitCafe repo is read through the workspace's app and cloned from GitCafe, as a bot", async () => {
  const k = await workspace(true);
  const dry = await k.ok(admin, "project_add", { machineId: "devbox", url: `https://${WEB}`, dryRun: true });
  expect(dry.inspect).toMatchObject({ repo: WEB, defaultBranch: "main", leadNeeds: "no CI found: the merge train merges its PRs on their review alone until the repo has CI" });
  await k.ok(admin, "project_add", { machineId: "devbox", url: WEB });
  await settle();
  const clones = (x: typeof k) => x.machine.calls.filter((c) => c.op === "repo_clone").map((c) => (c as { url: string }).url);
  expect(clones(k)).toEqual([`https://${WEB}`]);
  expect([...repos.allByProject(k.hub.db.conn).values()].flat().map((r) => r.repoKey)).toEqual([WEB]);
});

for (const [repo, page] of [[WEB, "https://git.cafe/acme/web"], [ORIGIN, "https://cursor.com/codebase/acme/web"]] as const) {
  test(`New Bot's name and Settings' pasted URL both add ${repo} to the bot`, async () => {
    for (const url of [repo, page]) {
      const k = await workspace(true, undefined, repo);
      const machineId = "devbox";
      const { projectId } = await k.ok(admin, "project_add", { machineId, create: true, title: "Notes", gitInit: false, intro: true });
      await k.ok(admin, "project_repo_add", { machineId, projectId, url });
      await settle();
      expect(k.machine.calls.filter((c) => c.op === "repo_clone")).toMatchObject([{ url: `https://${repo}` }]);
      expect(repos.of(k.hub.db.conn, { machineId, projectId }).map((r) => r.repoKey)).toContain(repo);
    }
  });
}

test("a mirror, a repo the app doesn't reach and a host that isn't connected are refused before any clone", async () => {
  const k = await workspace(true);
  const add = (url: string) => k.refusal("project_add", { machineId: "devbox", url });
  expect(await add("git.cafe/acme/mirror")).toEqual({ code: "invalid", message: "This repo lives on GitHub. Add it from there." });
  expect(await add("git.cafe/acme/secret")).toMatchObject({ code: "failed", message: expect.stringContaining("doesn't reach git.cafe/acme/secret"), fix: expect.stringContaining("Settings › Connections › GitCafe") });
  expect(await add("origin.cursor.com/acme/web")).toMatchObject({ code: "not_found", message: "This workspace isn't connected to Origin." });
  expect(k.machine.calls.some((c) => c.op === "repo_clone")).toBe(false);
});

test("CI and rules the host doesn't give are said, and the repo is still added", async () => {
  const k = await workspace(true);
  delete k.answers["/api/repos/acme/web/rulesets/evaluate?branch=main"];
  const dry = await k.ok(admin, "project_add", { machineId: "devbox", url: WEB, dryRun: true });
  expect(dry.inspect).toMatchObject({ repo: WEB, leadNeeds: "CI and merge rules unknown: GitCafe didn't give them" });
});

test("a clone the host refuses points at the connection, never at gh", async () => {
  const k = await workspace(true, "remote: Repository not found");
  await k.ok(admin, "project_add", { machineId: "devbox", url: WEB });
  await settle();
  const failed = events(k.hub).page(0, ["project.add_failed"]).events.at(-1)?.data as { fix: string };
  expect(failed.fix).toBe(`Check in Settings › Connections that fleetd's app on GitCafe reaches ${WEB}, then add it again`);
});

test("a folder whose repo is on a host that isn't connected is still added, and says so", async () => {
  const k = await workspace(false);
  k.machine.made.set("/work/web", true);
  const at = await k.ok(admin, "project_add", { machineId: "devbox", path: "/work/web", dryRun: true });
  expect(at.inspect).toMatchObject({ repo: WEB, leadNeeds: expect.stringContaining("GitCafe isn't connected") });
});
