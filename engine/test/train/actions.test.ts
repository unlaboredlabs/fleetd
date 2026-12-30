import { expect } from "bun:test";
import type { PrGetOutput } from "fleetd/contracts";
import { deliberate } from "fleetd/hub/train/reverts";
import { ownNumber, prUrl } from "fleetd/shared/git_host";
import { GithubError } from "../../src/github/index.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue } from "../../src/train/changes.ts";
import { GithubRateLimited, NO_GITHUB, type Pull } from "../../src/train/host.ts";
import * as own from "../../src/train/own.ts";
import { withOwn } from "../../src/train/own_host.ts";
import { AFTER } from "../../src/train/watch.ts";
import { bySystem, viewing } from "../../src/viewer.ts";
import { AREAS, instance, key, mcpClient } from "../harness.ts";
import { at, batchPr, readyTogether, squashes, change, clock, db, deps, hubOf, one, ownTest, peopleMerge, pr, pushed, reviewed, run, settle, setup, sha, two } from "./merge_kit.ts";
import { waiting } from "./standin.ts";

setup();
const repo = "acme/web";
const person = { personId: "p_dana", name: "Dana" };

async function client(team: string, role: "read" | "operate" = "operate", human = true, ports = [one.httpPort, two.httpPort]) {
  const [row] = await db.admin`select name from teams where team_id = ${team}`;
  if (human) await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${team}, ${person.personId}, 'Dana', 'owner', 0) on conflict do nothing`;
  const token = await key(db, team, `${role}-${human}-${ports[0]}`, human ? { role, human, person: person.personId } : { role });
  return mcpClient(ports, row.name, token);
}

ownTest("a person's hold stops a checked PR, release clears it and withdrawal closes it", async ({ a, b }) => {
  const number = 11;
  const input = { repo, number };
  pr(a, number, { head: { ref: "feature/retrain/batch", sha: sha("a", number), repo: { full_name: repo } } });
  const id = await reviewed(a, number);
  const ada = await client(a);
  const reader = await client(a, "read");
  const other = await client(b);
  const bot = await client(b, "operate", false);
  const h = hubOf(a);
  const get = () => ada.call<PrGetOutput>("pr_get", input);
  expect((await get()).can).toEqual(["comment", "open_on_host", "hold", "withdraw", "urgent"]);
  expect((await reader.call<PrGetOutput>("pr_get", input)).can).toEqual([]);
  const before = h.pullsRead.length;
  for (const name of ["pr_hold", "pr_withdraw", "pr_undo", "pr_open_on_host"]) {
    for (const who of [reader, bot, other]) {
      expect(await who.call(name, { ...input, ...(name === "pr_hold" && { hold: true }) })).toMatchObject({ refused: { code: who === other ? "not_found" : "forbidden" } });
    }
  }
  expect(h.pullsRead).toHaveLength(before);
  expect(await ada.call<{ ok: boolean }>("pr_hold", { ...input, hold: true, why: "Wait for Monday" })).toEqual({ ok: true });
  expect(h.pulls.get(number)?.labels).toContainEqual({ name: "hold" });
  h.runs.set(sha("a", number), [run("check", "success")]);
  await settle(a);
  expect(h.merges).toEqual([]);
  const held = await get();
  expect(held.pr.hold).toMatchObject({ why: "Wait for Monday", by: { person } });
  expect(held.can).toContain("release");
  expect(await ada.call<{ ok: boolean }>("pr_hold", { ...input, hold: false })).toEqual({ ok: true });
  expect(h.pulls.get(number)?.labels).not.toContainEqual({ name: "hold" });
  expect(await ada.call<{ ok: boolean }>("pr_withdraw", input)).toEqual({ ok: true });
  expect((await change(a, id)).state).toBe("abandoned");
  expect(h.pulls.get(number)?.state).toBe("closed");
  await settle(a);
  expect(h.merges).toEqual([]);
  const result = await get();
  expect(result.record?.history.map((e) => e.what)).toEqual(["written", "held", "released", "withdrawn"]);
  expect(result.record?.writtenBy.agent?.taskId).toBe(at[a]!.author);
  expect(result.can).toEqual(["comment", "open_on_host"]);
  expect(await ada.call("pr_open_on_host", input)).toMatchObject({ url: prUrl(repo, number) });
});

ownTest("a landing already claimed refuses the stop, and a pending stop prevents the claim", async ({ a }) => {
  pr(a, 27);
  const id = await reviewed(a, 27);
  const h = hubOf(a);
  const ada = await client(a);
  const input = { repo, number: 27 };
  const acquired = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const actions = trainArea({ ...deps, github: { ...deps.github, addLabel: async (...args) => {
    acquired.resolve();
    await finish.promise;
    await deps.github.addLabel(...args);
  } } });
  const slow = await instance(db, "slow", { clock, areas: AREAS.map((area) => area.name === "train" ? actions : area) });
  try {
    const operator = await client(a, "operate", true, [slow.httpPort]);
    const hold = operator.call<{ ok: boolean }>("pr_hold", { ...input, hold: true });
    await acquired.promise;
    h.runs.set(sha("a", 27), [run("check", "success")]);
    await settle(a);
    expect(h.merges).toEqual([]);
    finish.resolve();
    expect(await hold).toEqual({ ok: true });
    await settle(a);
    expect(h.merges).toEqual([]);
    expect(await ada.call<{ ok: boolean }>("pr_hold", { ...input, hold: false })).toEqual({ ok: true });
    await settle(a);
    expect((await change(a, id)).state).toBe("merged");
    expect(await ada.call<{ ok: boolean }>("pr_withdraw", input)).toHaveProperty("refused");
    const result = await ada.call<PrGetOutput>("pr_get", input);
    expect(result.record?.landed?.sha).toBe((await change(a, id)).mergedSha);
    expect(result.record?.history.at(-1)?.text).toBe(`Merged as ${result.record?.landed?.sha.slice(0, 7)}`);
    expect(result.record?.checks).toContainEqual({ name: "check", result: "success", sha: sha("a", 27) });
    expect(result.can).toContain("undo");
  } finally {
    finish.resolve();
    await slow.stop();
  }
});

ownTest("withdraw keeps the branch, and undo opens an independently reviewed change on the original road", async ({ a }) => viewing(bySystem("train test"), async () => {
  const main = sha("b", 1);
  const tip = sha("a", 1);
  const inverse = sha("e", 1);
  const refs = new Map([["main", main], ["work", tip]]);
  const made: string[] = [];
  const git = {
    defaultBranch: async () => "main", files: async () => [], drop: async () => {}, point: async () => {}, advance: async () => {},
    make: async (_s: unknown, _t: string, _r: string, c: { tree: string; parent: string }) => {
      expect(c).toMatchObject({ tree: main, parent: tip });
      return inverse;
    },
  };
  const github = withOwn({ ...NO_GITHUB, ...waiting, pull: deps.github.pull, close: deps.github.close,
    branchSha: async (_s, _t, _r, branch) => {
      const ref = refs.get(branch);
      if (!ref) throw new GithubError("missing", 404);
      return ref;
    },
    contains: async (_s, _t, _r, ancestor, head) => ancestor === head,
    commit: async (_s, _t, _r, at) => ({ tree: at, parents: [main] }),
    createBranch: async (_s, _t, _r, branch, at) => { refs.set(branch, at); made.push(branch); },
  }, git);
  const train = { ...deps, github, undoGit: git };
  const after = { ...AFTER, verify: { workflowRun: async () => ({ path: "", head_sha: tip }), mergedPullsOf: async () => [], revertPull: async (_s: unknown, _team: string, _repo: string, _n: number, body: string) => {
    expect(deliberate(body)).toBe(true);
    pr(a, 33);
    return { number: 33, url: prUrl(repo, 33) };
  } } };
  const live = await instance(db, "local", { clock, areas: AREAS.map((area) => area.name === "train" ? trainArea(train, after) : area) });
  try {
    const { projectRef, workstreamId } = at[a]!;
    const { service } = live;
    const { change: direct } = await service.db.transaction(a, (tx) => own.handIn(tx, { repo, branch: "work", base: "main", title: "Add cart", body: "Cart", draft: false }, clock.now()));
    const input = { repo, number: direct.number };
    await enqueue(train, service, a, projectRef, { workstreamId, prUrl: prUrl(repo, direct.number) });
    const ada = await client(a, "operate", true, [live.httpPort]);
    expect(await ada.call<{ ok: boolean }>("pr_hold", { ...input, hold: true })).toEqual({ ok: true });
    expect(await ada.call("pr_get", input)).toMatchObject({ pr: { title: "Add cart", hold: { by: { person } } }, body: "Cart" });
    expect(await ada.call<{ ok: boolean }>("pr_hold", { ...input, hold: false })).toEqual({ ok: true });
    expect(await ada.call<{ ok: boolean }>("pr_withdraw", input)).toEqual({ ok: true });
    expect(refs.get("work")).toBe(tip);
    expect((await service.db.transaction(a, (tx) => own.get(tx, repo, direct.number)))?.closedMs).toBe(clock.now());
    await service.db.transaction(a, (tx) => own.landed(tx, repo, direct.number, tip, clock.now()));
    refs.set("main", tip);
    expect(await ada.call<{ repo: string; number: number }>("pr_undo", input)).toEqual({ repo, number: ownNumber(2) });
    expect(made).toHaveLength(1);
    const undo = await service.db.transaction(a, (tx) => own.get(tx, repo, ownNumber(2)));
    expect(deliberate(undo!.body)).toBe(true);
    expect(refs.get("main")).toBe(tip);
    expect(refs.get(made[0]!)).toBe(inverse);
    pr(a, 31, { merged: true, state: "closed" });
    expect(await ada.call<{ repo: string; number: number }>("pr_undo", { repo, number: 31 })).toEqual({ repo, number: 33 });
    for (const number of [ownNumber(2), 33]) {
      const [row] = await db.admin`select state from changes where team_id = ${a} and pr_number = ${number}`;
      expect(row.state).toBe("queued");
    }
    expect(await ada.call<{ repo: string; number: number }>("pr_undo", input)).toEqual({ repo, number: ownNumber(2) });
    expect(await ada.call<{ ok: boolean }>("pr_withdraw", { repo, number: ownNumber(2) })).toEqual({ ok: true });
    expect((await ada.call<PrGetOutput>("pr_get", input)).can).toContain("undo");
    expect(await ada.call<{ repo: string; number: number }>("pr_undo", input)).toEqual({ repo, number: ownNumber(3) });
  } finally {
    await live.stop();
  }
}));

ownTest("withdrawing one member invalidates the whole batch even if its checks pass", async ({ a }) => {
  squashes(a);
  const h = hubOf(a);
  const [x, y] = await readyTogether(a, [21, 22]);
  await settle(a);
  const batch = batchPr(h);
  expect(h.batch).toEqual([21, 22]);
  const ada = await client(a);
  expect(await ada.call("pr_hold", { repo, number: batch, hold: true })).toMatchObject({ refused: { code: "invalid" } });
  expect(await ada.call<{ ok: boolean }>("pr_withdraw", { repo, number: 22 })).toEqual({ ok: true });
  h.runs.set(h.pulls.get(batch)!.head.sha, [run("check", "success")]);
  await settle(a);
  expect((await change(a, y!)).state).toBe("abandoned");
  expect((await change(a, x!)).state).toBe("merged");
  expect(h.merges).toEqual([`#21 at ${sha("a", 21)}`]);
});

ownTest("a lost draft response recovers the same PR, and its number, reviews and close belong to the change", async ({ a }) => viewing(bySystem("train test"), async () => {
  const branch = "work";
  const tip = sha("a", 1);
  const base = sha("b", 1);
  const hostNumber = 31;
  let opens = 0;
  let draft: Pull | undefined;
  const listed = async () => draft ? [draft] : [];
  const github = withOwn({
    ...GithubRateLimited, NO_GITHUB, ...waiting,
    branchSha: async (_s, _t, _r, ref) => ref === branch ? tip : base,
    contains: async (_s, _t, _r, from, to) => from === to,
    openPull: async (_s, _t, _r, head, target, title, body, isDraft) => {
      opens++;
      expect(isDraft).toBe(true);
      if (opens === 1) throw new Error("offline before sending the request");
      draft = { number: hostNumber, title, body, merged: false, state: "open", draft: true,
        head: { ref: head, sha: tip, repo: { full_name: repo } }, base: { ref: target } };
      throw new Error("lost answer");
    },
    pull: async (_s, _t, _r, n) => {
      expect(n).toBe(hostNumber);
      return draft!;
    },
    pullsFrom: listed, openPulls: listed, labelledPulls: async () => [hostNumber],
  }, { defaultBranch: async () => "main", files: async () => [], drop: async () => {}, point: async () => {}, advance: async () => {}, make: async () => tip });
  const train = { ...deps, github };
  const live = await instance(db, "draft", { clock, areas: AREAS.map((area) => area.name === "train" ? trainArea(train) : area) });
  try {
    const { service } = live;
    const { projectRef, workstreamId } = at[a]!;
    const { change: { number } } = await service.db.transaction(a, (tx) => own.handIn(tx, { repo, branch, base: "main", title: "Cart", body: "Cart", draft: false }, clock.now()));
    const submit = (n: number) => enqueue(train, service, a, projectRef, { workstreamId, prUrl: prUrl(repo, n) });
    const direct = await submit(number);
    const ada = await client(a, "operate", true, [live.httpPort]);
    const open = () => ada.call("pr_open_on_host", { repo, number });
    expect(await open()).toHaveProperty("refused");
    // The next train read retries a request that never reached GitHub. Its
    // response is lost too, so another read finds the existing draft by marker.
    await expect(github.pull(service, a, repo, number)).rejects.toThrow("lost answer");
    const url = prUrl(repo, hostNumber);
    expect(await open()).toMatchObject({ url });
    expect(await open()).toMatchObject({ url });
    expect(opens).toBe(2);
    expect((await submit(hostNumber)).changeId).toBe(direct.changeId);
    expect((await github.openPulls(service, a, repo)).map((p) => p.number)).toEqual([number]);
    expect(await github.labelledPulls(service, a, repo, "fleetd-train")).toEqual([]);
    expect(await ada.call("pr_get", { repo, number: hostNumber })).toMatchObject({ pr: { number, hostPr: { number: hostNumber, url } } });
    draft!.state = "closed";
    expect((await github.pull(service, a, repo, number)).labels).toContainEqual({ name: "hold" });
    expect(await ada.call("pr_hold", { repo, number: hostNumber, hold: false })).toMatchObject({ ok: true });
    expect((await github.pull(service, a, repo, number)).labels).toEqual([]);
    expect(await db.admin`select 1 from events where team_id = ${a} and type = 'change.host_pr'`).toHaveLength(2);
    const outside = { merged: true, merged_by: { login: "sam" }, merge_commit_sha: sha("e", 4) };
    Object.assign(draft!, outside);
    expect(await github.pull(service, a, repo, number)).toMatchObject(outside);
  } finally {
    await live.stop();
  }
}));
