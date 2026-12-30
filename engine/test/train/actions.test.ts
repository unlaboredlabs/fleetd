import { expect } from "bun:test";
import type { PrGetOutput } from "fleetd/contracts";
import { deliberate } from "fleetd/hub/train/reverts";
import { ownNumber, prUrl } from "fleetd/shared/git_host";
import { Github, GithubError } from "../../src/github/index.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue } from "../../src/train/changes.ts";
import { trainGithub } from "../../src/train/github.ts";
import { GithubRateLimited, GithubUnavailable, NO_GITHUB, type Pull } from "../../src/train/host.ts";
import * as own from "../../src/train/own.ts";
import { ownGit } from "../../src/train/own_git.ts";
import { withOwn } from "../../src/train/own_host.ts";
import { AFTER } from "../../src/train/watch.ts";
import { bySystem, viewing } from "../../src/viewer.ts";
import { AREAS, instance, key, mcpClient } from "../harness.ts";
import { at, batchPr, readyTogether, squashes, change, clock, db, deps, hubOf, one, ownTest, peopleMerge, pr, pushed, reviewed, run, settle, setup, sha, two } from "./merge_kit.ts";
import { drain, waiting } from "./standin.ts";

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
    expect(result.record?.allowedBy?.rule).toBe("Merge train");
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
    expect((await ada.call<PrGetOutput>("pr_get", input)).can).not.toContain("open_on_host");
    expect(await ada.call("pr_open_on_host", input)).toMatchObject({ refused: { code: "invalid", message: "This change was withdrawn. Its branch is still there." } });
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

ownTest("a person sees a direct change's failing then passing checks before allowing the merge", async ({ a }) => {
  await peopleMerge(a);
  const number = ownNumber(1);
  const head = sha("a", number);
  const h = hubOf(a);
  pr(a, number);
  await one.service.db.transaction(a, async (tx) => {
    await own.handIn(tx, { repo, branch: "work", base: "main", title: "Add cart", body: "Cart", draft: false }, clock.now());
    await own.pushed(tx, repo, number, head);
  });
  const ada = await client(a);
  const get = () => ada.call<PrGetOutput>("pr_get", { repo, number });
  h.runs.set(head, [run("check", "failure")]);
  await reviewed(a, number);
  await settle(a);
  expect((await get()).checks).toMatchObject([{ name: "check", state: "failing" }]);
  h.runs.set(head, [run("check", "neutral")]);
  await settle(a);
  const neutral = await get();
  expect(neutral.can).not.toContain("merge");
  expect(neutral.pr.checks).toMatchObject({ state: "failing", passed: 0, failed: 1 });
  expect(neutral.checks).toMatchObject([{ name: "check", state: "failing", conclusion: "neutral" }]);
  h.runs.set(head, [run("check", "success")]);
  await settle(a);
  const ready = await get();
  expect(ready.can).toContain("merge");
  expect(ready.checks).toMatchObject([{ name: "check", state: "passing" }]);
  expect(ready.record?.checks).toEqual([{ name: "check", result: "success", sha: head }]);
  const checks = ["skipped", "not_started", "neutral"].map((result) => ({ name: result, result, sha: head }));
  await db.admin`update train_waits set state = ${JSON.stringify({ checks })} where team_id = ${a} and kind = 'change_checks'`;
  expect((await get()).pr.checks).toMatchObject({ pending: 0, notRun: 2, passed: 0, failed: 1 });
  expect(await ada.call("pr_comment", { repo, number, text: "Why?" })).toHaveProperty("thread");
  const held = await get();
  expect(held.can).not.toContain("merge");
  expect(held.pr.review).toMatchObject({ state: "changes_requested", people: 1 });
  expect(await ada.call("pr_merge", { repo, number })).toMatchObject({ refused: { code: "failed" } });
});

for (const moved of [true, false]) {
  ownTest(`a delayed merge keeps the reported time and only the merged head's checks (pushed: ${moved})`, async ({ a, time }) => {
    const h = hubOf(a);
    pr(a, 70);
    await reviewed(a, 70);
    h.runs.set(sha("a", 70), [run("check", "success")]);
    h.onMerge = () => { throw new GithubRateLimited(time.ms + 80_000); };
    await settle(a);
    if (moved) {
      pushed(a, 70);
      h.runs.set(sha("b", 70), [run("check", "failure")]);
    }
    const at = new Date(time.ms + 10_000).toISOString();
    h.pulls.set(70, { ...h.pulls.get(70)!, state: "closed", merged: true, merged_by: { login: "outside" }, merged_at: at, merge_commit_sha: sha("c", 70) });
    time.ms += 3_600_000;
    await settle(a);
    const { record } = await (await client(a)).call<PrGetOutput>("pr_get", { repo, number: 70 });
    expect(record?.checks.some((c) => c.sha === sha("a", 70))).toBe(!moved);
    expect(record?.landed).toEqual({ at, sha: sha("c", 70) });
    expect(record?.history.at(-1)).toMatchObject({ what: "landed", at, who: { login: "outside" } });
    expect(record?.allowedBy).toBeUndefined();
  });
}

ownTest("a policy change in CI and a later outside merge never authorize the train", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 66);
  await reviewed(a, 66);
  await settle(a);
  await peopleMerge(a);
  h.runs.set(sha("a", 66), [run("check", "success")]);
  await settle(a);
  const ada = await client(a);
  const get = () => ada.call<PrGetOutput>("pr_get", { repo, number: 66 });
  const held = await get();
  expect(held.pr.queue?.heldFor).toBe("person");
  expect(held.record?.allowedBy).toBeUndefined();
  h.pulls.set(66, { ...h.pulls.get(66)!, state: "closed", merged: true, merged_by: { login: "outside" }, merge_commit_sha: sha("c", 66) });
  await settle(a);
  const { record } = await get();
  expect(record?.allowedBy).toBeUndefined();
  expect(record?.history.at(-1)?.who).toEqual({ login: "outside" });
});

for (const reply of ["normal", "cut short", "cut short after push", "lost", "refused", "lost from App", "lost during App lookup outage", "before attempt", "other bot", "refused from App"] as const) {
  ownTest(`a person's merge request, GitHub reply ${reply}, is credited only for a confirmed landing on that head`, async ({ a, time }) => {
    time.ms += 250;
    const number = 72;
    const h = hubOf(a);
    await peopleMerge(a);
    pr(a, number);
    const head = sha("a", number);
    h.runs.set(head, [run("check", "success")]);
    const id = await reviewed(a, number);
    await settle(a);
    const ada = await client(a);
    const input = { repo, number };
    expect(await ada.call("pr_merge", input)).toMatchObject({ asked: true });
    const outage = reply === "lost during App lookup outage";
    const confirmed = reply === "normal" || reply === "cut short" || reply === "lost from App" || outage;
    const bot = outage || ["lost from App", "before attempt", "other bot", "refused from App"].includes(reply);
    const login = bot ? "fleetd[bot]" : reply === "refused" ? "another[bot]" : "sam";
    h.onMerge = () => {
      if (reply === "normal") return;
      if (bot) {
        const pull = h.pulls.get(number)!;
        pull.merged_by = { login, type: "Bot", id: reply === "other bot" ? 43 : 42 };
        if (!outage) pull.trainBotId = 42;
        const merged = time.ms + (reply === "before attempt" ? -1000 : 100);
        pull.merged_at = outage ? new Date(time.ms + 1000).toISOString() : new Date(merged).toISOString().replace(/\.\d{3}Z$/, "Z");
        if (reply !== "refused from App") {
          h.unanswered.add(number);
          return;
        }
        Object.assign(pull, { state: "closed", merged: true, merge_commit_sha: sha("c", number) });
        throw new GithubError("Refused", 405);
      }
      if (reply === "cut short after push") pushed(a, number);
      h.pulls.set(number, { ...h.pulls.get(number)!, state: "closed", merged: true, merge_commit_sha: sha("c", number),
        merged_by: { login, type: reply === "refused" ? "Bot" : "User" } });
      if (reply === "lost") throw new GithubUnavailable("no response");
      if (reply === "refused") throw new GithubError("Refused", 405);
      throw new GithubError("GitHub merged it but didn't say the merge commit", 200);
    };
    if (outage) {
      let available = false;
      const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) {
        if (decodeURIComponent(new URL(request.url).pathname) === "/users/fleetd[bot]") {
          return available ? Response.json({ id: 42 }) : Response.json({ message: "Unavailable" }, { status: 503 });
        }
        return Response.json(h.pulls.get(number));
      } });
      try {
        const github = new Github({ api: server.url.origin, web: server.url.origin }, { clock, sleep: async () => {} });
        h.readMerged = trainGithub(async () => ({ github, auth: { bearer: "test" } }), 12345, "fleetd").pull;
        await settle(a);
        time.ms += 120_000;
        await settle(a);
        expect((await change(a, id)).state).not.toBe("merged");
        available = true;
        time.ms += 120_000;
        await settle(a);
      } finally {
        server.stop(true);
      }
    } else {
      await settle(a);
      time.ms += 120_000;
      await settle(a);
    }
    expect(h.tried).toBe(1);
    if (reply === "lost from App" || outage) expect(h.merges).toHaveLength(1);
    const c = await change(a, id);
    expect(c.state).toBe("merged");
    expect(!!c.byHand).toBe(!confirmed);
    const { record } = await ada.call<PrGetOutput>("pr_get", input);
    expect(record?.landed?.sha).toBe(sha("c", number));
    if (confirmed) {
      expect(record?.allowedBy).toEqual({ person: c.mergeAsked!.by, at: c.mergeAsked!.at });
      expect(record?.checks).toEqual([{ name: "check", result: "success", sha: head }]);
    } else {
      expect(record?.allowedBy).toBeUndefined();
      expect(record?.history.at(-1)?.who).toEqual({ login });
    }
  });
}

for (const follower of [false, true]) ownTest(`a ${follower ? "follower" : "batch"} merged on GitHub between polls keeps its own checks on each member`, async ({ a }) => {
  squashes(a);
  const h = hubOf(a);
  await readyTogether(a, [21, 22]);
  await settle(a);
  if (follower) {
    const lead = h.pulls.get(batchPr(h))!;
    await readyTogether(a, [23, 24]);
    await settle(a);
    expect(batchPr(h)).not.toBe(lead.number);
    h.runs.set(lead.head.sha, [run("check", "success")]);
  }
  const batch = h.pulls.get(batchPr(h))!;
  h.runs.set(batch.head.sha, [run("batch-only", "success")]);
  Object.assign(batch, { state: "closed", merged: true, merged_by: { login: "outside" }, merge_commit_sha: sha("c", batch.number) });
  await settle(a);
  const ada = await client(a);
  for (const number of follower ? [21, 22, 23, 24] : [21, 22]) {
    const { record } = await ada.call<PrGetOutput>("pr_get", { repo, number });
    expect(record?.history.at(-1)?.who).toEqual({ login: "outside" });
    expect(record?.allowedBy).toBeUndefined();
    expect(record?.checks).toContainEqual({ name: "batch-only", result: "success", sha: batch.head.sha });
  }
});

ownTest("a PR merged separately never inherits the rejected batch's checks", async ({ a, time }) => {
  squashes(a);
  const h = hubOf(a);
  await readyTogether(a, [21, 22]);
  await settle(a);
  const batch = batchPr(h);
  const head = h.pulls.get(batch)!.head.sha;
  h.runs.set(head, [run("check", "success"), run("batch-only", "success")]);
  h.onMerge = (n) => {
    if (n === batch) h.pulls.set(21, { ...h.pulls.get(21)!, state: "closed", merged: true, merge_commit_sha: sha("c", 21) });
  };
  h.refuse.set(batch, "Base branch was modified");
  await settle(a);
  time.ms += 120_000;
  await settle(a);
  const { record } = await (await client(a)).call<PrGetOutput>("pr_get", { repo, number: 21 });
  expect(record?.landed?.sha).toBe(sha("c", 21));
  expect(record?.checks.some((c) => c.sha === head)).toBe(false);
});

ownTest("undo of a closed batch member survives a refused enqueue but never removes another member's files", async ({ a }) => {
  squashes(a);
  const h = hubOf(a);
  const [first] = await readyTogether(a, [21, 22]);
  await settle(a);
  const batch = batchPr(h);
  // The other PR moves during the squash. Its old work landed even though
  // its train row now belongs to the new head.
  h.onMerge = (n) => { if (n === batch) pushed(a, 22); };
  h.runs.set(h.pulls.get(batch)!.head.sha, [run("check", "success")]);
  await settle(a);
  expect((await change(a, first!)).state).toBe("merged");
  const [old] = await db.admin`select data from change_history where team_id = ${a} and repo = ${repo}
    and number = 22 and data ->> 'what' = 'landed'`;
  expect(old?.data).toMatchObject({ head: sha("a", 22), sha: (await change(a, first!)).mergedSha,
    allowedBy: { rule: "Merge train" }, checks: [{ name: "check", result: "success", sha: h.pulls.get(batch)!.head.sha }] });
  const next = await (await client(a)).call<PrGetOutput>("pr_get", { repo, number: 22 });
  expect(next.pr.state).toBe("open");
  expect(next.record?.landed).toBeUndefined();
  expect(next.record?.allowedBy).toBeUndefined();
  const { projectRef, workstreamId } = at[a]!;
  await expect(enqueue(deps, one.service, a, projectRef, { workstreamId, prUrl: prUrl(repo, 21) })).rejects.toThrow("closed");
  let shared = true;
  let commits = 0;
  const actions = trainArea({ ...deps,
    github: { ...deps.github, range: async () => ({ base: sha("b", 7), commits: [] }) },
    undoGit: {
      files: async (_s, _t, _r, _base, head) => [{ path: head, status: "added" }, ...(shared ? [{ path: "common", status: "added" }] : [])],
      make: async () => sha("d", ++commits), drop: async () => {},
    },
  });
  const live = await instance(db, "undo", { clock, areas: AREAS.map((area) => area.name === "train" ? actions : area) });
  try {
    const ada = await client(a, "operate", true, [live.httpPort]);
    const input = { repo, number: 21 };
    const detail = await ada.call<PrGetOutput>("pr_get", input);
    expect(detail.can).toContain("undo");
    expect(detail.record?.allowedBy?.rule).toBe("Merge train");
    expect(detail.record?.checks).toEqual([{ name: "check", result: "success", sha: h.pulls.get(batch)!.head.sha }]);
    expect(await ada.call("pr_undo", input)).toMatchObject({ refused: { code: "invalid" } });
    expect(commits).toBe(0);
    shared = false;
    expect(await ada.call<{ repo: string; number: number }>("pr_undo", input)).toEqual({ repo, number: batch + 1 });
    expect(commits).toBe(3);
  } finally {
    await live.stop();
  }
});

ownTest("two observers of a direct landing queue one draft close, even when it retries", async ({ a }) => viewing(bySystem("train test"), async () => {
  const landed = sha("c", 1);
  pr(a, 37, { draft: true });
  const both = Promise.withResolvers<void>();
  let reads = 0;
  let retry = false;
  const github = withOwn({
    ...deps.github,
    branchSha: async (_s, _t, _r, ref) => {
      if (ref === "main") return landed;
      throw new GithubError("Missing", 404);
    },
    contains: async () => {
      if (++reads === 2) both.resolve();
      await both.promise;
      return true;
    },
    close: async (...args) => {
      if (!retry) throw new GithubError("interrupted", 502);
      await deps.github.close(...args);
    },
  }, ownGit(async () => "main"));
  const areas = AREAS.map((area) => area.name === "train" ? trainArea({ ...deps, github }) : area);
  const pair = await Promise.all(["first", "second"].map((name) => instance(db, name, { clock, areas })));
  try {
    const number = await one.service.db.transaction(a, async (tx) => {
      const { change } = await own.handIn(tx, { repo, branch: "work", base: "main", title: "Cart", body: "", draft: false }, clock.now());
      await tx`update own_changes set host_marker = gen_random_uuid(), host_pr = 37, tried = array[${landed}] where number = ${change.number}`;
      return change.number;
    });
    await Promise.all(pair.map(({ service }) => github.pull(service, a, repo, number)));
    await drain(pair);
    const jobs = await db.admin`update jobs set due_at = now(), leased_until = null where team_id = ${a} and kind = 'train.close_draft' returning attempts`;
    retry = true;
    await drain(pair);
    expect(jobs).toHaveLength(1);
    expect(hubOf(a).closings).toEqual([`#37: Landed as ${landed}`]);
    expect(hubOf(a).pulls.get(37)?.state).toBe("closed");
  } finally {
    await Promise.all(pair.map((i) => i.stop()));
  }
}));

ownTest("a lost draft response recovers the same PR, and its number, reviews and close belong to the change", async ({ a }) => viewing(bySystem("train test"), async () => {
  const branch = "work";
  const tip = sha("a", 1);
  const base = sha("b", 1);
  const hostNumber = 31;
  let opens = 0;
  let draft: Pull | undefined;
  const listed = async () => draft ? [draft] : [];
  const github = withOwn({
    ...NO_GITHUB, ...waiting,
    people: async () => ({ repository: { p31: null } }),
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
    draft!.base.ref = "release"; // A retarget before the retry must not disconnect the original draft.
    const url = prUrl(repo, hostNumber);
    expect(await open()).toMatchObject({ url });
    expect(await open()).toMatchObject({ url });
    expect(opens).toBe(2);
    draft!.base.ref = "main";
    expect((await submit(hostNumber)).changeId).toBe(direct.changeId);
    const after = [prUrl(repo, 83)];
    expect((await enqueue(train, service, a, projectRef, { workstreamId, prUrl: url, after })).after).toEqual(after);
    await expect(enqueue(train, service, a, projectRef, { workstreamId, prUrl: direct.prUrl, after: [url] })).rejects.toThrow("itself");
    pr(a, 42);
    const child = await enqueue(deps, service, a, projectRef, { workstreamId, prUrl: prUrl(repo, 42), after: [url, direct.prUrl] });
    expect(child.after).toEqual([direct.prUrl]);
    expect((await github.openPulls(service, a, repo)).map((p) => p.number)).toEqual([number]);
    expect(await github.labelledPulls(service, a, repo, "fleetd-train")).toEqual([]);
    await expect(github.people(service, a, repo, [number])).rejects.toThrow("reviews for acme/web#31");
    expect(await ada.call("pr_get", { repo, number: hostNumber })).toMatchObject({ pr: { number, hostPr: { number: hostNumber, url } } });
    draft!.state = "closed";
    expect((await github.pull(service, a, repo, number)).labels).toContainEqual({ name: "hold" });
    expect(await ada.call("pr_hold", { repo, number: hostNumber, hold: false })).toMatchObject({ ok: true });
    expect((await github.pull(service, a, repo, number)).labels).toEqual([]);
    expect(await db.admin`select 1 from events where team_id = ${a} and type = 'change.host_pr'`).toHaveLength(2);
    const outside = { merged: true, merged_by: { login: "sam" }, merge_commit_sha: sha("e", 4) };
    const next = sha("f", 4);
    await service.db.transaction(a, (tx) => own.landing(tx, repo, number, "main", { tip, base, sha: sha("c", 1) }));
    Object.assign(draft!, outside, { head: { ...draft!.head, sha: next } });
    expect(await github.pull(service, a, repo, number)).toMatchObject({ ...outside, head: { sha: next } });
    expect((await service.db.transaction(a, (tx) => own.get(tx, repo, number)))?.landing).toBeUndefined();
  } finally {
    await live.stop();
  }
}));

ownTest("a merge to a different branch holds the change, and a recovered historical draft gets a fresh close job", async ({ a }) => viewing(bySystem("train test"), async () => {
  const tip = sha("a", 3);
  const landed = sha("c", 3);
  const refs = new Map([["second", sha("e", 4)], ["main", sha("d", 5)]]);
  const id = crypto.randomUUID();
  const head = `fleetd/scratch/draft-${id}/head`, base = `fleetd/scratch/draft-${id}/base`;
  refs.set(head, landed);
  refs.set(base, "b".repeat(40));
  pr(a, 39, { body: `<!-- fleetd-draft:${id} -->`, head: { ref: head, sha: landed, repo: { full_name: repo } }, base: { ref: base } });
  const github = withOwn({
    ...deps.github,
    branchSha: async (_s, _t, _r, name) => {
      if (!refs.has(name)) throw new GithubError("Missing", 404);
      return refs.get(name)!;
    },
  }, {
    defaultBranch: async () => "main", files: async () => [], point: async () => {}, advance: async () => {}, make: async () => tip,
    drop: async (_s, _t, _r, name, at) => { expect(refs.get(name)).toBe(at); refs.delete(name); },
  });
  const areas = AREAS.map((area) => area.name === "train" ? trainArea({ ...deps, github }) : area);
  const live = await instance(db, "late", { clock, areas });
  try {
    const { service } = live;
    pr(a, 38, { state: "closed", merged: true, base: { ref: "release" }, merge_commit_sha: tip });
    const [first, second, reused] = await service.db.transaction(a, async (tx) => {
      const make = async (branch: string) => (await own.handIn(tx, { repo, branch, title: branch, base: "main", body: "", draft: false }, clock.now())).change.number;
      const n = await make("first");
      const m = await make("second");
      await tx`insert into trains(repo, machine_id, project_id, watch_since_ms) values (${repo}, 'm1', 'p1', 0)`;
      await tx`update own_changes set host_marker = gen_random_uuid(), host_pr = 38 where number = ${n}`;
      await own.pushed(tx, repo, m, tip);
      await own.landed(tx, repo, m, landed, clock.now());
      await tx`update own_changes set host_marker = ${id} where number = ${m}`;
      const reused = await make("second");
      await own.pushed(tx, repo, reused, refs.get("second")!);
      return [n, m, reused] as const;
    });
    expect(await github.pull(service, a, repo, first)).toMatchObject({ merged: false, labels: [{ name: "hold" }] });
    const ada = await client(a, "operate", true, [live.httpPort]);
    const input = { repo, number: second };
    // A worker that already read the old state is about to remove its claimed job.
    await service.db.transaction(a, async (tx) => {
      await tx`insert into jobs (kind, data, due_at, claim) values ('train.close_draft', ${input}::jsonb, now(), gen_random_uuid())`;
    });
    // Opening the page must recover the missing link without a direct tool call.
    const page = await ada.call<PrGetOutput>("pr_get", input);
    expect(page.pr.state).toBe("merged");
    expect(page.pr.hostPr).toBeUndefined();
    await db.admin`delete from jobs where team_id = ${a} and kind = 'train.close_draft' and claim is not null`;
    expect(await db.admin`select 1 from jobs where team_id = ${a} and kind = 'train.close_draft'`).toHaveLength(1);
    refs.delete("second");
    const worker = await instance(db, "recover", { clock, areas });
    try {
      await drain([worker]);
      await github.pull(worker.service, a, repo, second);
      expect((await github.openPulls(worker.service, a, repo)).map((p) => p.number)).not.toContain(39);
      await drain([worker]);
    } finally {
      await worker.stop();
    }
    expect(await service.db.transaction(a, (tx) => own.get(tx, repo, second))).toMatchObject({ hostPr: 39, hostClosed: true });
    expect((await service.db.transaction(a, (tx) => own.get(tx, repo, reused)))?.hostPr).toBeUndefined();
    expect(await ada.call("pr_open_on_host", input)).toMatchObject({ url: prUrl(repo, 39) });
    expect((await ada.call<PrGetOutput>("pr_get", input)).can).toContain("open_on_host");
    expect(hubOf(a).pulls.get(39)?.state).toBe("closed");
    expect([...refs.keys()]).toEqual(["main"]);
  } finally {
    await live.stop();
  }
}));

for (const order of ["linked first", "lost before sending", "lost after creation", "lost with delayed visibility", "lost with 422", "old marker", "withdrawn"]) {
  ownTest(`opening a direct change on GitHub, ${order}, never creates a PR after landing`, async ({ a }) => viewing(bySystem("train test"), async () => {
    const tip = sha("a", 1), base = sha("b", 1);
    const refs = new Map([["main", base], ["work", tip]]);
    let createdRefs = 0;
    const number = await one.service.db.transaction(a, async (tx) => {
      await tx`insert into trains(repo, machine_id, project_id, watch_since_ms) values (${repo}, 'm1', 'p1', 0)`;
      const { change } = await own.handIn(tx, { repo, branch: "work", base: "main", title: "Cart", body: "", draft: false }, clock.now());
      await own.pushed(tx, repo, change.number, tip);
      if (order === "old marker") {
        await own.landed(tx, repo, change.number, tip, clock.now());
        const id = crypto.randomUUID();
        await tx`update own_changes set host_marker = ${id} where number = ${change.number}`;
        refs.set(`fleetd/scratch/draft-${id}/head`, tip);
        refs.set(`fleetd/scratch/draft-${id}/base`, base);
      }
      return change.number;
    });
    const land = async () => {
      refs.set("main", tip);
      await github.pull(two.service, a, repo, number);
    };
    const github = withOwn({
      ...deps.github,
      branchSha: async (_s, _t, _r, ref) => {
        if (!refs.has(ref)) throw new GithubError("Missing", 404);
        return refs.get(ref)!;
      },
      contains: async (_s, _t, _r, from, to) => from === to,
      commit: async () => ({ tree: tip, parents: [base] }),
      createBranch: async (_s, _t, _r, name, at) => { createdRefs++; refs.set(name, at); },
      openPull: async (_s, _t, _r, branch, target, _title, body) => {
        const racing = branch === "work" && order.startsWith("lost");
        if (racing) await land();
        if (racing && order === "lost before sending") throw new Error("offline");
        if (racing && order === "lost with 422") throw new GithubError("No commits", 422);
        const n = 70 + hubOf(a).pulls.size;
        pr(a, n, { body, head: { ref: branch, sha: tip, repo: { full_name: repo } }, base: { ref: target } });
        if (racing) throw new Error("lost reply");
        return n;
      },
    }, { ...ownGit(async () => "main"), drop: async (_s, _t, _r, name) => { refs.delete(name); } });
    const live = await instance(db, "opening", { clock, areas: AREAS.map((area) => area.name === "train" ? trainArea({ ...deps, github }) : area) });
    try {
      const ada = await client(a, "operate", true, [live.httpPort]);
      const open = (n = number) => ada.call<{ url: string }>("pr_open_on_host", { repo, number: n });
      const url = prUrl(repo, 70);
      if (order.startsWith("lost")) expect(await open()).toHaveProperty("refused");
      if (["lost before sending", "old marker", "lost with 422"].includes(order)) {
        if (order === "lost before sending") await drain([live]);
        if (order === "lost with 422") await db.admin`update jobs set claim = gen_random_uuid() where team_id = ${a} and kind = 'train.close_draft'`;
        expect(await open()).toMatchObject({ refused: { code: "invalid", message: "This change has already landed." } });
        await db.admin`delete from jobs where team_id = ${a} and kind = 'train.close_draft' and claim is not null`;
        await drain([live]);
        expect(hubOf(a).pulls.size).toBe(0);
        expect(createdRefs).toBe(0);
        expect([...refs.keys()]).toEqual(["main", "work"]);
        return;
      }
      if (!order.startsWith("lost")) expect(await open()).toEqual({ url });
      if (order === "withdrawn") {
        expect(await ada.call("pr_withdraw", { repo, number })).toMatchObject({ ok: true });
        expect((await ada.call<PrGetOutput>("pr_get", { repo, number })).can).toContain("open_on_host");
        expect(await open(70)).toEqual({ url });
      } else {
        if (order === "linked first") await land();
        expect(await db.admin`select 1 from jobs where team_id = ${a} and kind = 'train.close_draft'`).toHaveLength(1);
        if (order === "lost with delayed visibility") {
          // GitHub accepted the draft but omitted it from the first lookup.
          const pulls = hubOf(a).pulls;
          const accepted = pulls.get(70)!;
          pulls.delete(70);
          await drain([live]);
          expect(hubOf(a).closings).toEqual([]);
          pulls.set(70, accepted);
          await ada.call("pr_get", { repo, number });
        }
        await drain([live]);
        expect(hubOf(a).closings).toEqual([`#70: Landed as ${tip}`]);
        expect(hubOf(a).pulls.get(70)?.state).toBe("closed");
        expect((await ada.call<PrGetOutput>("pr_get", { repo, number })).pr.hostPr).toEqual({ number: 70, url });
      }
      expect(await open()).toEqual({ url });
      expect(hubOf(a).pulls.size).toBe(1);
      expect([...refs.keys()]).toEqual(["main", "work"]);
    } finally {
      await live.stop();
    }
  }));
}

ownTest("no new draft is offered after main fast-forwards to the writer's tip", async ({ a }) => viewing(bySystem("train test"), async () => {
  const base = sha("a", 1), first = sha("b", 2), tip = sha("c", 3);
  const refs = new Map([["main", tip], ["work", tip]]);
  const github = withOwn({
    ...deps.github,
    branchSha: async (_s, _t, _r, name) => {
      if (!refs.has(name)) throw new GithubError("Missing", 404);
      return refs.get(name)!;
    },
    contains: async (_s, _t, _r, from, to) => from === to,
    commit: async () => ({ tree: tip, parents: [first] }),
  }, { defaultBranch: async () => "main", files: async () => [], drop: async () => {}, point: async () => {}, advance: async () => {}, make: async () => tip });
  const live = await instance(db, "fast-forward", { clock, areas: AREAS.map((area) => area.name === "train" ? trainArea({ ...deps, github }) : area) });
  try {
    const number = await live.service.db.transaction(a, async (tx) => {
      await tx`insert into trains(repo, machine_id, project_id, watch_since_ms) values (${repo}, 'm1', 'p1', 0)`;
      const { change } = await own.handIn(tx, { repo, branch: "work", base: "main", title: "Two commits", body: "", draft: false }, clock.now());
      await own.pushed(tx, repo, change.number, tip);
      await own.landing(tx, repo, change.number, "main", { tip, base, sha: sha("d", 4) });
      return change.number;
    });
    expect((await github.pull(live.service, a, repo, number)).merge_commit_sha).toBe(tip);
    const ada = await client(a, "operate", true, [live.httpPort]);
    expect((await ada.call<PrGetOutput>("pr_get", { repo, number })).can).not.toContain("open_on_host");
    expect(await ada.call("pr_open_on_host", { repo, number })).toMatchObject({ refused: { code: "invalid", message: "This change has already landed." } });
    expect(hubOf(a).pulls.size).toBe(0);
  } finally {
    await live.stop();
  }
}));
