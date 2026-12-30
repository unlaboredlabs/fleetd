// The train's host port with the service's real record. The shared train cases cover the queue around it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Service } from "../../src/area.ts";
import { Github, GithubError } from "../../src/github/index.ts";
import { GithubUnavailable, NO_GITHUB, REVIEW_TASKS } from "../../src/train/host.ts";
import { landedBase } from "../../src/train/restack.ts";
import { conflicted, earlyMigration } from "../../src/train/regen.ts";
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
      point: async (_s, _t, _r, ref, made, expected) => {
        if (refs.get(ref) !== expected) throw new GithubError("ref changed", 409);
        refs.set(ref, made);
      },
      drop: async (_s, _t, _r, ref, expected) => {
        if (refs.get(ref) !== expected) throw new GithubError("ref changed", 409);
        refs.delete(ref);
      },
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
    refs.set("fleetd/land/1", "unrelated");
    await expect(github.rebase(service, teamId, repo, before, false)).rejects.toThrow();
    expect(refs.get("fleetd/land/1")).toBe("unrelated");
    refs.delete("fleetd/land/1");
    // Neither a PR label job nor a hold or human merge decision can prevent the landing checks starting.
    deps.host.whoMerges = async () => ({ merges: "people", rules: { person: [], itself: [] } });
    await github.addLabel(service, teamId, repo, prNumber, "hold");
    expect((await takeBaseIn(deps, service, teamId, change, await read()))?.sha).toBe(sha);
    await github.removeLabel(service, teamId, repo, prNumber, "hold");
    expect(refs.get("fleetd/land/1")).toBe(sha);
    expect((await takeBaseIn(deps, service, teamId, change, before))?.sha).toBe(sha);
    expect((await read()).head.sha).toBe(sha);
    // When no provider reported, the CI history check needs to find the landing head among recent changes.
    expect((await github.recentPulls(service, teamId, repo)).pulls).toMatchObject([{ number: prNumber, head: { ref: "fleetd/land/1", sha } }]);
    const closed = { ...before, state: "closed" as const, created_at: "2030-01-01T00:00:00Z" };
    const previous = { ...closed, merged: true, created_at: "2029-01-01T00:00:00Z" };
    deps.host.branchPrefix = async () => "agent-";
    github.pullsFrom = async () => [previous, { ...closed, number: 2 }];
    const child = { ...before, base: { ...before.base, ref: branch } };
    expect(await landedBase(deps, service, teamId, change, child)).toMatchObject({ kind: "closed", closed: 2 });
    github.pullsFrom = async () => [{ ...previous, number: 2 }, closed];
    expect(await landedBase(deps, service, teamId, change, child)).toMatchObject({ kind: "closed", closed: prNumber });
    // C1 reopened after the PR merged and was withdrawn again. Its creation date still predates the PR.
    github.pullsFrom = async () => [
      { ...closed, number: 2, merged: true, closed_at: "2030-01-02T00:00:00Z" },
      { ...closed, created_at: previous.created_at, closed_at: "2030-01-03T00:00:00Z" },
    ];
    expect(await landedBase(deps, service, teamId, change, child)).toMatchObject({ kind: "closed", closed: prNumber });
    // The writer is the only one who may regenerate their branch or rename a migration.
    github.file = async () => ({ text: JSON.stringify({ generated: ["gen"], run: ["bun run gen"], migrations: "db" }) });
    github.addedFiles = async () => ["db/001_old.sql"];
    github.fileNames = async () => ["002_new.sql"];
    expect(await conflicted(deps, service, teamId, change, before, "conflicts")).toBe("bounced");
    expect(await earlyMigration(deps, service, teamId, change, before)).toContain("001_old.sql");
    expect(await db.admin`select 1 from train_regens where team_id = ${teamId}`).toHaveLength(0);
    refs.set(branch, "d".repeat(40));
    await expect(github.merge(service, teamId, repo, prNumber, sha, "squash")).rejects.toThrow("Head branch was modified");
    expect((await service.db.transaction(teamId, (tx) => own.get(tx, repo, prNumber)))?.tried).toEqual([]);
    refs.set(branch, tip);
    git.advance = async (_s, _t, _r, _base, _from, _to, writer) => {
      expect(writer).toEqual({ branch, tip });
      await expect(github.addLabel(service, teamId, repo, prNumber, "hold")).rejects.toThrow("being updated");
      await expect(github.close(service, teamId, repo, prNumber, "stop")).rejects.toThrow("being updated");
      refs.set(branch, "e".repeat(40));
      throw new GithubError("writer moved", 409);
    };
    await expect(github.merge(service, teamId, repo, prNumber, sha, "squash")).rejects.toThrow("Head branch was modified");
    expect((await read()).head.sha).toBe(refs.get(branch)!);
    expect(refs.get("main")).toBe(base);
    refs.set(branch, tip);
    await github.rebase(service, teamId, repo, await read(), false);
    // An expired lease and a lost reply leave GitHub free to finish the write. A refused retry cannot settle it.
    const stop = async () => {
      await expect(github.addLabel(service, teamId, repo, prNumber, "hold")).rejects.toThrow("confirmation");
      await expect(github.close(service, teamId, repo, prNumber, "stop")).rejects.toThrow("confirmation");
    };
    git.advance = async () => {
      await db.admin`delete from leases where team_id = ${teamId} and name = ${`land:${repo}:${prNumber}`}`;
      await stop();
      throw new GithubUnavailable("connection lost");
    };
    const merge = () => github.merge(service, teamId, repo, prNumber, sha, "squash");
    await expect(merge()).rejects.toThrow("connection lost");
    git.advance = async () => { throw new GithubError("retry refused", 409); };
    await expect(merge()).rejects.toThrow("retry refused");
    await stop();
    expect(await read()).toMatchObject({ state: "open", labels: [] });
    // Another push to main rules out that request. A hold can now succeed.
    refs.set("main", "f".repeat(40));
    await github.addLabel(service, teamId, repo, prNumber, "hold");
    await github.removeLabel(service, teamId, repo, prNumber, "hold");
    // A replacement since preparation is not ours to delete.
    refs.set("fleetd/land/1", "other");
    await github.close(service, teamId, repo, prNumber, "stop");
    expect(refs.get("fleetd/land/1")).toBe("other");
    expect((await read()).state).toBe("closed");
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
    const service = { clock } as Service;
    await expect(git.advance(service, "team", repo, "main", base, sha, { branch: "writer", tip })).rejects.toThrow("did not confirm");
    expect(calls[1]!.variables).toEqual({ repo: "repo", updates: [
      { name: "refs/heads/writer", beforeOid: tip, afterOid: tip, force: false },
      { name: "refs/heads/main", beforeOid: base, afterOid: sha, force: false },
    ] });
    const ref = "fleetd/land/1";
    await expect(git.point(service, "team", repo, ref, sha, undefined)).rejects.toThrow("did not confirm");
    await expect(git.point(service, "team", repo, ref, sha, tip)).rejects.toThrow("did not confirm");
    await expect(git.drop(service, "team", repo, ref, sha)).rejects.toThrow("did not confirm");
    const name = "refs/heads/" + ref;
    expect(calls[3]!.variables.updates).toEqual([{ name, beforeOid: "0".repeat(40), afterOid: sha, force: false }]);
    expect(calls[5]!.variables.updates).toEqual([{ name, beforeOid: tip, afterOid: sha, force: true }]);
    expect(calls[7]!.variables.updates).toEqual([{ name, beforeOid: sha, afterOid: "0".repeat(40), force: false }]);
  } finally {
    server.stop(true);
  }
});
