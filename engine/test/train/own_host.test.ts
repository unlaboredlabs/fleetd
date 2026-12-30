// The train's host port with the service's real record. The shared train cases cover the queue around it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Service } from "../../src/area.ts";
import { Github, GithubError } from "../../src/github/index.ts";
import { NO_GITHUB, REVIEW_TASKS } from "../../src/train/host.ts";
import { takeBaseIn } from "../../src/train/base_in.ts";
import { handIn } from "../../src/train/hand_in.ts";
import * as own from "../../src/train/own.ts";
import { ownGit, type OwnGit } from "../../src/train/own_git.ts";
import { withOwn } from "../../src/train/own_host.ts";
import { bySystem, viewing } from "../../src/viewer.ts";
import { database, instance, type TestDb } from "../harness.ts";
import { seedTrainTeam, simulated, waiting } from "./standin.ts";

let db: TestDb;
beforeAll(async () => void (db = await database()));
afterAll(async () => await db?.drop());

const repo = "acme/web";
const base = "b".repeat(40);
const tip = "a".repeat(40);
const sha = "c".repeat(40);

test("only the writer's pushed branch can join, and a late push prevents landing the old tip", () => viewing(bySystem("train test"), async () => {
  const one = await instance(db, "own");
  const { service } = one;
  try {
    const { teamId, author, projectRef } = await seedTrainTeam(db, one, service.clock, "own", { merges: "fleetd" });
    const branch = "agent-a";
    await db.admin`update tasks set data = data || ${{ branch }}::jsonb where team_id = ${teamId} and data ->> 'taskId' = ${author}`;
    const refs = new Map([["main", base]]);
    const calls: string[] = [];
    let defaultBranch = "main";
    const git: OwnGit = {
      defaultBranch: async () => defaultBranch,
      make: async (_s, _t, _r, input) => {
        expect(input).toMatchObject({ tree: tip, parent: base, by: tip });
        expect(input.message).toContain("Change: C1");
        return sha;
      },
      point: async (_s, _t, _r, ref, made) => void refs.set(ref, made),
      advance: async () => { throw new Error("unexpected push"); },
      files: async () => [],
    };
    const github = withOwn({
      ...NO_GITHUB, ...waiting,
      recentPulls: async () => ({ pulls: [], more: false }),
      workflowFiles: async () => [[".github/workflows/ci.yml", "on: [pull_request, push]\njobs:\n  pr:\n    if: github.event.pull_request.labels\n"]],
      branchSha: async (_s, _t, _r, name) => {
        calls.push(name);
        const at = refs.get(name);
        if (!at) throw new GithubError("missing", 404);
        return at;
      },
      contains: async (_s, _t, _r, ancestor, head) => ancestor === head || ancestor === base,
      commit: async (_s, _t, _r, at) => ({ tree: at, parents: [] }),
    }, git);
    const deps = { github, host: { ...simulated, githubRepos: async () => [repo] }, reviewers: REVIEW_TASKS };
    const given = { repo, branch, base: "main", title: "Cart", body: "", taskId: author };
    const ready = (more: Partial<typeof given> = {}) => handIn(deps, service, teamId, projectRef, { ...given, ...more });
    await expect(ready({ repo: "elsewhere/web" })).rejects.toThrow("not a GitHub repo");
    await expect(ready({ branch: "someone-else" })).rejects.toThrow("isn't one of");
    expect(calls).toEqual([]);
    await expect(ready()).rejects.toThrow("has no branch");
    expect(await service.db.transaction(teamId, (tx) => own.open(tx, repo))).toEqual([]);
    refs.set(branch, tip);
    const change = await ready();
    const { prNumber } = change;
    const read = () => github.pull(service, teamId, repo, prNumber);
    // A default branch renamed since admission may never become a temporary ref.
    const before = await read();
    defaultBranch = "fleetd/land/1";
    await expect(github.rebase(service, teamId, repo, before, false)).rejects.toThrow("temporary branch");
    expect(refs.has(defaultBranch)).toBe(false);
    defaultBranch = "main";
    // A job that reads PR labels cannot delay review of a change that has no PR.
    expect((await takeBaseIn(deps, service, teamId, change, await read()))?.sha).toBe(sha);
    expect(refs.get("fleetd/land/1")).toBe(sha);
    expect((await read()).head.sha).toBe(sha);
    // When no provider reported, the CI history check needs to find the landing head among recent changes.
    expect((await github.recentPulls(service, teamId, repo)).pulls).toMatchObject([{ number: prNumber, head: { ref: "fleetd/land/1", sha } }]);
    refs.set(branch, "d".repeat(40));
    await expect(github.merge(service, teamId, repo, prNumber, sha, "squash")).rejects.toThrow("Head branch was modified");
    expect((await read()).head.sha).toBe(refs.get(branch)!);
    expect((await service.db.transaction(teamId, (tx) => own.get(tx, repo, prNumber)))?.tried).toEqual([]);
  } finally {
    await one.stop();
  }
}));

test("the base moves by an unforced update from its exact old commit, and a missing answer is not success", async () => {
  const calls: { query: string; variables: Record<string, unknown> }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const call = await request.json() as typeof calls[number];
      calls.push(call);
      return Response.json({ data: call.query.startsWith("query") ? { repository: { id: "repo" } } : {} });
    },
  });
  try {
    const clock = { now: () => Date.now() };
    const github = new Github({ api: server.url.origin, web: server.url.origin }, { clock });
    const git = ownGit(async () => "main", async () => ({ github, auth: { bearer: "test" } }));
    await expect(git.advance({ clock } as Service, "team", repo, "main", base, sha)).rejects.toThrow("did not confirm");
    expect(calls[1]!.variables).toEqual({ repo: "repo", ref: "refs/heads/main", from: base, to: sha });
    expect(calls[1]!.query).toContain("beforeOid: $from, afterOid: $to, force: false");
  } finally {
    server.stop(true);
  }
});
