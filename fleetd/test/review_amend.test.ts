import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { type Caller, Registry } from "../src/hub/api/registry.ts";
import { McpEndpoint } from "../src/hub/mcp/endpoint.ts";
import { people } from "../src/hub/people/store.ts";
import { PrsGitHub } from "../src/hub/prs/github.ts";
import { register } from "../src/hub/prs/tools.ts";
import { getCouncil, recordChoice, setNeedsYou } from "../src/hub/reviews/council_store.ts";
import { replanError, roster } from "../src/hub/reviews/plan.ts";
import { reviewCanResume, runOf, saveRun } from "../src/hub/reviews/run.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import { record, type ReviewVerdict } from "../src/hub/reviews/verdicts.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { HELD } from "../src/hub/train/notes.ts";
import { WAIT_BLOCKED, WAIT_CI } from "../src/hub/train/records.ts";
import type { PrGetOutput, ReviewAmendInput } from "../src/shared/contracts.ts";
import { git, Kit, PROJECT, REPO } from "./train_kit.ts";
import { project, workstream } from "./work-kit.ts";

setDefaultTimeout(30_000);
const kits: Kit[] = [];
afterEach(() => { for (const kit of kits.splice(0)) kit.done(); });
const first = { model: "claude-opus-5-5", effort: "high" } as const;
const second = { model: "gpt-6.3-astra", effort: "high" } as const;
const pr = { repo: REPO, number: 7 };
const grants = [{ role: "admin", machines: "*" }] as const;
const summary = "Checked the complete change and the focused test cases on this head.";

async function lab(initial = [first, second]) {
  const kit = new Kit();
  kits.push(kit);
  const { db, train, host } = kit;
  const hub = new Hub({ home: kit.dir, listen: { host: "127.0.0.1", port: 0 } }, db, kit.clock);
  const owner = hub.auth.keys.createKey("Owner device", [...grants], "human").info;
  project(hub, PROJECT);
  const order = workstream(hub, PROJECT, "Test order");
  host.picked = [first, second].map(slot => ({ ...slot, fast: false }));
  host.assignedReviewers = () => initial.map(slot => ({ ...slot, fast: false, mandate: "exact" }));
  const reviews = withReviews(train, host);
  hub.area("merge_train", () => ({ train, reviews, host: new HubHost(hub) }));
  kit.pr(7, "fleetd/T7-example", { "file.md": "new version\n" });
  const change = await kit.enqueue(7);
  const { changeId } = change;
  hub.area("prs", () => new PrsGitHub({ run: async () => ({ exitCode: 0, stderr: "", stdout: JSON.stringify({
    number: 7, state: "OPEN", title: "Example", headRefOid: kit.change(7).headSha, headRefName: change.branch,
  }) }) }, kit.clock));
  const tools = new Registry();
  register(tools);
  const read = async (caller: Caller = owner) => {
    const result = await tools.call(hub, caller, "pr_get", pr);
    if ("error" in result) throw result.error;
    return result.output as PrGetOutput;
  };
  const run = () => runOf(db.conn, changeId)!;
  const input = async (): Promise<ReviewAmendInput> => ({ ...pr, headSha: kit.change(7).headSha, confirm: true, reviewers: [second],
    revision: (await read()).reviewAssignment!.revision });
  const amend = (body: unknown, caller: Caller = owner) => tools.call(hub, caller, "review_amend", body);
  const write = (taskId: string, extra: Partial<ReviewVerdict> = {}) => {
    const { headSha } = kit.change(7);
    const data = { taskId, prHeadSha: headSha, blocking: 0, nonBlocking: 0, summary, findings: [], ...extra };
    db.conn.query("INSERT INTO review_verdicts (task_id, sha, blocking, at_ms, data) VALUES (?, ?, ?, ?, ?)")
      .run(taskId, headSha, data.blocking, kit.clock.ms, JSON.stringify(data));
  };
  return { kit, hub, owner, tools, order, reviews, change, read, run, input, amend, write };
}

test("only an active owner device with authority over this order can see or confirm; MCP cannot call it", async () => {
  const { hub, owner, tools, order, read, input, amend, run } = await lab();
  const before = run();
  const body = await input();
  const keys = hub.auth.keys;
  const admin = people(hub).create("Tester", "admin");
  for (const caller of [keys.createKey("Agent", [...grants], "agent").info,
    keys.createKeyFor("Admin", [...grants], "human", admin.personId).info,
    keys.createKey("Limited", [{ role: "operate", machines: "*" }], "human").info]) {
    expect((await read(caller)).reviewAssignment).toBeUndefined();
    expect(await amend(body, caller)).toMatchObject({ error: { error: { code: "forbidden" } } });
  }
  const endpoint = new McpEndpoint(tools);
  expect(endpoint.toolsList().tools.some(tool => tool.name === "review_amend")).toBe(false);
  const rpc = (method: string, session?: string) => endpoint.handle(hub, owner, new Request("http://localhost/mcp", {
    method: "POST", headers: { "content-type": "application/json", accept: "*/*", ...(session ? { "mcp-session-id": session } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { name: "review_amend", arguments: body } }),
  }));
  const session = (await rpc("initialize")).headers.get("mcp-session-id")!;
  expect(await (await rpc("tools/call", session)).json()).toMatchObject({ error: { code: -32602 } });
  // Another person's approved order is still work inside an order: only its starter leaving stops it.
  hub.db.conn.query("UPDATE workstreams SET data = ? WHERE n = 1").run(JSON.stringify({ ...order, startedBy: admin }));
  expect((await read()).reviewAssignment).toBeDefined();
  hub.db.conn.query("UPDATE people SET removed_ms = 1 WHERE person_id = ?").run(admin.personId);
  expect((await read()).reviewAssignment).toBeUndefined();
  expect(await amend(body)).toMatchObject({ error: { error: { code: "forbidden" } } });
  expect(run()).toEqual(before);
});

test("confirmation is bound to the exact live assignment, head, open state, enabled picks and device at commit", async () => {
  const { kit, hub, owner, change, run, input, amend, read } = await lab();
  const before = run();
  const body = await input();
  for (const patch of [{ confirm: false }, { confirm: undefined }, { revision: "old" }, { number: 8 }, { headSha: "0".repeat(40) },
    { reviewers: [] }, { reviewers: [second, first] }, { reviewers: [{ ...second, effort: "low" }] }, { reviewers: Array(33).fill(second) }]) {
    expect(await amend({ ...body, ...patch })).toHaveProperty("error");
  }
  const pull = kit.gh.pulls.get(7)!;
  pull.state = "closed";
  expect(await amend(body)).toHaveProperty("error");
  pull.state = "open";
  const { train, host } = kit;
  const picks = host.picked;
  host.picked = picks.slice(0, 1);
  expect(await amend(body)).toHaveProperty("error");
  host.picked = picks;
  for (const state of ["ci", "rebasing", "merging", "merged", "abandoned", "refused"] as const) {
    train.records.put({ ...change, state });
    expect((await read()).reviewAssignment).toBeUndefined();
    expect(await amend(body)).toHaveProperty("error");
  }
  train.records.put(change);
  const original = train.github.pull.bind(train.github);
  train.github.pull = async (...args) => ({ ...await original(...args), head: { sha: "1".repeat(40), ref: change.branch } });
  expect(await amend(body)).toHaveProperty("error");
  train.github.pull = async (...args) => {
    const result = await original(...args);
    hub.auth.keys.revoke(owner.keyId);
    return result;
  };
  expect(await amend(body)).toMatchObject({ error: { error: { code: "forbidden" } } });
  expect(run()).toEqual(before);
});

test("one winner, with audit, fresh exact review, partial evidence and wait cleanup surviving restart", async () => {
  const { kit, hub, owner, reviews, change, read, run, input, amend, write } = await lab();
  const { host, db, train } = kit;
  const { changeId, headSha } = change;
  kit.pr(8, "fleetd/T8-other", { "other.md": "other\n" });
  const other = await kit.enqueue(8);
  const unrelated = runOf(db.conn, other.changeId);
  host.tasks.get("T50")!.parked = true;
  await reviews.again(change);
  expect(run().pending).toBeUndefined();
  const before = roster(run().slots);
  const proof = { command: "bun test", output: "not equal" };
  write("T51", { blocking: 1, nonBlocking: 1, findings: [
    { severity: "blocking", claim: "Broken result", evidence: "trace", repro: proof },
    { severity: "nonBlocking", claim: "Note to author" },
  ] });
  await reviews.again(change);
  expect(host.sends).toHaveLength(1);
  const request = "legacy-usage-retry";
  saveRun(db.conn, changeId, { ...run(), pending: { request, kind: "failure", why: run().slots[0]!.waiting! } }, kit.clock.ms);
  const body = await input();
  train.records.startWait(change, WAIT_CI, headSha, 1, "waiting");
  train.records.startWait(change, WAIT_BLOCKED, headSha, 1, "waiting");
  const cancel = host.cancelTask.bind(host);
  host.cancelTask = async (...args) => {
    if (args[2] === "T50") throw new Error("Node temporarily unavailable");
    await cancel(...args);
  };
  const results = await Promise.all([amend(body), amend({ ...body, reviewers: [first] })]);
  host.cancelTask = cancel;
  expect(run().retiring).toEqual(["T50"]);
  expect(reviewCanResume(db, "T50")).toBe(false);
  expect(host.task("T51")?.state).toBe("cancelled");
  expect(results[0]).toHaveProperty("output");
  expect(results[1]).toHaveProperty("error");
  expect(await amend(body)).toHaveProperty("error");
  await expect(reviews.decide(PROJECT, { ...pr, headSha, request, action: "retry" })).rejects.toThrow();
  expect(train.records.wait(changeId, WAIT_BLOCKED)).toBeUndefined();
  expect(train.records.wait(changeId, WAIT_CI)).toBeDefined();
  const after = [{ ...second, mandate: "exact" as const }];
  expect(roster(run().slots)).toEqual(after);
  expect(replanError(run().slots, [first])).toBeDefined();
  expect(run().earlier).toMatchObject([{ id: "M1", evidence: "trace", repro: proof }]);
  expect((await read()).pr.council?.findings).toMatchObject([{ state: "open" }, { claim: "Note to author" }]);
  const rows = db.conn.query<{ data: string; person_id: string; at_ms: number }, []>("SELECT * FROM audit_log").all();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ person_id: owner.person!.personId, at_ms: kit.clock.ms });
  expect(JSON.parse(rows[0]!.data)).toEqual({ changeId, headSha, before, after, revision: body.revision });
  db.conn.query(`INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, data) VALUES (50, ?, ?, 'W1', 'running', ?)`)
    .run(PROJECT.machineId, PROJECT.projectId, JSON.stringify(host.task("T50")));
  await expect(record(hub, { task: "T50", by: "reviewer", projectRef: PROJECT }, {
    prHeadSha: headSha, blocking: 0, nonBlocking: 0, summary, findings: [],
  })).rejects.toThrow("Only the current reviewer");
  const restarted = withReviews(kit.restarted(), host);
  expect(await restarted.again(change)).toEqual({ kind: "pending" });
  expect(host.task("T50")?.state).toBe("cancelled");
  expect(host.task("T51")?.state).toBe("cancelled");
  expect(host.task("T52")?.state).toBe("running");
  expect(runOf(db.conn, other.changeId)).toEqual(unrelated);
  expect(host.spawns.at(-1)).toMatchObject({ model: second.model, reasoning: "high" });
  expect(host.spawns.at(-1)?.prompt).toContain("M1");
  expect(restarted.gateReady(change)).toBe(false);
  write("T54", { resolved: [{ id: "M1", status: "open" }] });
  await restarted.handle({ seq: 1, eventType: "review.verdict", data: { taskId: "T54" } });
  expect(restarted.gateReady(change)).toBe(false);
  expect(host.sends).toHaveLength(1);
  expect(getCouncil(db.conn, changeId)?.snapshot?.findings).toMatchObject([{ state: "open", claim: "Broken result" }, { claim: "Note to author" }]);
});

test("a fixed partial finding keeps its ID when the replacement reports a different blocker after restart", async () => {
  const { kit, change, write, input, amend, run } = await lab();
  write("T50", { blocking: 1, findings: [{ severity: "blocking", claim: "Original defect", evidence: "trace" }] });
  expect(await amend(await input())).toHaveProperty("output");
  const restarted = withReviews(kit.restarted(), kit.host);
  await restarted.again(change);
  write("T52", { blocking: 1, resolved: [{ id: "M1", status: "fixed" }], findings: [{ severity: "blocking", claim: "Different defect" }] });
  await restarted.handle({ seq: 1, eventType: "review.verdict", data: { taskId: "T52" } });
  expect(run().settled).toMatchObject([{ id: "M2", claim: "Different defect" }]);
  expect(getCouncil(kit.db.conn, change.changeId)?.snapshot?.findings).toMatchObject([
    { state: "open", claim: "Different defect" }, { state: "fixed", claim: "Original defect" },
  ]);
});

async function roundLimit() {
  const fixture = await lab([first]);
  const { kit, reviews, change, write } = fixture;
  const council = () => getCouncil(kit.db.conn, change.changeId)!;
  const resolved = [{ id: "M1", status: "open" as const }];
  write("T50", { blocking: 1, findings: [{ severity: "blocking", claim: "Original defect" }] });
  await reviews.again(change);
  for (const taskId of ["T51", "T52"]) {
    kit.pr(7, change.branch, { "file.md": `revision for ${taskId}\n` });
    await kit.train.step(REPO);
    write(taskId, { resolved });
    await reviews.again(kit.change(7));
  }
  expect(council()).toMatchObject({ round: 3, needsYou: { limit: "rounds" } });
  const revision = (await fixture.read()).pr.council!.ask!.revision;
  await reviews.choose(REPO, 7, "round", { by: "lead", isPerson: false, authorize: project => expect(project).toEqual(PROJECT) });
  return { ...fixture, council, resolved, revision };
}

test("an old One more round click cannot override a grant after a same-head reviewer change", async () => {
  const { kit, hub, owner, tools, reviews, write, input, amend, run, council, resolved } = await roundLimit();
  const grant = council().choice;
  expect(grant).toMatchObject({ choice: "round", by: "lead", headSha: kit.change(7).headSha });
  expect(await amend({ ...await input(), reviewers: [first, second] })).toHaveProperty("output");
  await reviews.again(kit.change(7));
  write("T53", { resolved, blocking: 1, findings: [{ severity: "blocking", claim: "Replacement defect" }] });
  await reviews.again(kit.change(7));
  const replacement = run();
  const stale = await tools.call(hub, owner, "review_choose", { ...pr, choice: "round" });
  expect(run()).toEqual(replacement);
  for (const taskId of ["T53", "T54"]) expect(kit.host.task(taskId)?.state).toBe("running");
  expect(await amend(await input())).toHaveProperty("output");
  expect(run().earlier).toMatchObject([{ id: "M1", claim: "Original defect" }]);
  expect(run().retained).toContainEqual(expect.objectContaining({ bucket: "note", claim: "Replacement defect" }));
  expect(council().extraRounds).toBe(1);
  expect(stale).toMatchObject({ error: { error: { code: "invalid" } } });
  const audit = kit.db.conn.query<{ data: string }, []>("SELECT data FROM audit_log ORDER BY n LIMIT 1").get();
  expect(JSON.parse(audit!.data).supersededChoice).toEqual(grant);
});

test("only the displayed replacement verdict can be accepted at the next same-head limit", async () => {
  const { kit, hub, owner, tools, reviews, write, input, amend, run, read, revision } = await roundLimit();
  expect(await amend(await input())).toHaveProperty("output");
  const live = kit.change(7);
  await reviews.again(live);
  write("T53", { resolved: [{ id: "M1", status: "open" }], blocking: 1, findings: [{ severity: "blocking", claim: "Replacement defect" }] });
  await reviews.again(live);
  expect(run().settled).toMatchObject([{ id: "M1", claim: "Original defect" }, { bucket: "note", claim: "Replacement defect" }]);
  for (const choice of ["merge", "round"]) {
    for (const click of [{ ...pr, choice }, { ...pr, choice, revision }]) {
      expect(await tools.call(hub, owner, "review_choose", click)).toMatchObject({ error: { error: { code: "invalid" } } });
      expect(reviews.gateReady(live)).toBe(false);
    }
  }
  const current = (await read()).pr.council!.ask!.revision;
  expect(revision).toBeDefined();
  expect(current).not.toBe(revision);
  expect(await tools.call(hub, owner, "review_choose", { ...pr, choice: "merge", revision: current })).toHaveProperty("output");
  expect(reviews.gateReady(live)).toBe(true);
});

test("an amendment reserves a partial finding inherited from a push before the first roster change", async () => {
  const { kit, reviews, change, write, input, amend, run } = await lab();
  write("T50", { blocking: 1, findings: [{ severity: "blocking", claim: "Original partial defect" }] });
  await reviews.again(change);
  kit.pr(7, change.branch, { "file.md": "new diff after partial report\n" });
  await kit.train.step(REPO);
  expect(run().earlier).toMatchObject([{ id: "M1", claim: "Original partial defect" }]);
  expect(await amend(await input())).toHaveProperty("output");
  const live = kit.change(7);
  await reviews.again(live);
  write("T54", { resolved: [{ id: "M1", status: "fixed" }], blocking: 1, findings: [{ severity: "blocking", claim: "Replacement defect" }] });
  await reviews.again(live);
  expect(run().settled).toMatchObject([{ id: "M2", claim: "Replacement defect" }]);
  expect(getCouncil(kit.db.conn, change.changeId)?.snapshot?.findings).toMatchObject([
    { state: "open", claim: "Replacement defect" }, { state: "fixed", claim: "Original partial defect" },
  ]);
});

test("a push during replacement review reserves the partial blocker's ID after both reviewers resolve it", async () => {
  const { kit, reviews, change, write, input, amend, run } = await lab([first]);
  expect(await amend({ ...await input(), reviewers: [first, second] })).toHaveProperty("output");
  await reviews.again(change);
  write("T51", { blocking: 1, findings: [{ severity: "blocking", claim: "Partial defect" }] });
  await reviews.again(change);
  kit.pr(7, change.branch, { "file.md": "a different diff\n" });
  await kit.train.step(REPO);
  const live = kit.change(7);
  expect(live.patchId).not.toBe(change.patchId);
  expect(run().earlier).toMatchObject([{ id: "M1", claim: "Partial defect" }]);
  const restarted = withReviews(kit.restarted(), kit.host);
  const resolved = [{ id: "M1", status: "fixed" as const }];
  write("T53", { resolved, blocking: 1, findings: [{ severity: "blocking", claim: "Unrelated defect" }] });
  write("T54", { resolved });
  await restarted.again(live);
  expect(restarted.gateReady(live)).toBe(false);
  expect(run().settled).toMatchObject([{ id: "M2", claim: "Unrelated defect" }]);
  expect(getCouncil(kit.db.conn, change.changeId)?.snapshot?.findings).toMatchObject([
    { state: "open", claim: "Unrelated defect" }, { state: "fixed", claim: "Partial defect" },
  ]);
});

test("a merge choice blocks amendment on its own patch but cannot revive after amendment on another head", async () => {
  const { kit, change, reviews, amend, run } = await lab();
  const choice = { choice: "merge" as const, isPerson: true, by: "owner",
    headSha: change.headSha, patchId: change.patchId!, atMs: kit.clock.ms };
  recordChoice(kit.db.conn, change.changeId, choice);
  expect(reviews.assignment(change)).toBeUndefined();
  kit.pr(7, change.branch, { "file.md": "another version\n" });
  await kit.train.step(REPO);
  const live = kit.change(7);
  expect(live.headSha).not.toBe(change.headSha);
  const assignment = reviews.assignment(live);
  expect(assignment).toBeDefined();
  expect(await amend({ ...pr, headSha: live.headSha, revision: assignment!.revision, reviewers: [second], confirm: true })).toHaveProperty("output");
  expect(reviews.gateReady(live)).toBe(false);
  git(kit.origin, ["update-ref", `refs/heads/${change.branch}`, change.headSha]);
  await kit.train.refresh(REPO);
  const restored = kit.change(7);
  expect(restored.headSha).toBe(change.headSha);
  expect(reviews.gateReady(restored)).toBe(false);
  expect(restored).toMatchObject({ state: "reviewing", reviews: [] });
  expect(roster(run().slots)).toEqual([{ ...second, mandate: "exact" }]);
  const audit = kit.db.conn.query<{ data: string }, []>("SELECT data FROM audit_log").get();
  expect(JSON.parse(audit!.data).supersededChoice).toEqual(choice);
});

test("prior clean approvals cannot carry, even after an A to B to A replacement; holds are not cleared", async () => {
  const { kit, reviews, change, read, run, input, amend, write } = await lab();
  const { changeId, headSha, patchId } = change;
  write("T50");
  write("T51");
  await reviews.handle({ seq: 1, eventType: "review.verdict", data: { taskId: "T51" } });
  const ready = kit.change(7);
  expect(ready.state).toBe("ready");
  const body = await input();
  kit.train.records.put({ ...ready, lastError: HELD });
  expect((await read()).reviewAssignment).toBeUndefined();
  expect(await amend(body)).toHaveProperty("error");
  kit.train.records.put(ready);
  expect(await amend(body)).toHaveProperty("output");
  expect(kit.change(7)).toMatchObject({ state: "reviewing", reviews: [] });
  expect(reviews.gateReady(change)).toBe(false);
  const single = await input();
  expect(await amend({ ...single, reviewers: [first, second] })).toHaveProperty("output");
  expect(await amend(await input())).toHaveProperty("output");
  expect(await amend({ ...single, reviewers: [first, second] })).toHaveProperty("error");
  await reviews.again(kit.change(7));
  expect(run().slots).toMatchObject([{ taskId: "T52" }]);
  expect(reviews.gateReady(change)).toBe(false);
  write("T52");
  await reviews.handle({ seq: 2, eventType: "review.verdict", data: { taskId: "T52" } });
  expect(kit.change(7).reviews.map(review => review.taskId)).toEqual(["T52"]);
  expect(await amend({ ...await input(), reviewers: [first] })).toHaveProperty("output");
  await reviews.again(kit.change(7));
  write("T53", { blocking: 1, findings: [{ severity: "blocking", path: "file.md", line: 1, claim: "Newly discovered defect" }] });
  await reviews.again(kit.change(7));
  expect(run().settled).toMatchObject([{ bucket: "must", claim: "Newly discovered defect" }]);
  expect(reviews.gateReady(kit.change(7))).toBe(false);
  setNeedsYou(kit.db.conn, changeId, { limit: "rounds", patchId: patchId!, headSha, why: "Review limit", atMs: 1 }, 1);
  expect((await read()).reviewAssignment).toBeUndefined();
});
