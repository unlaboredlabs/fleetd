import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { privateHash, privatePolicy, type PrivateAssignment, type PrivatePublisher } from "../src/bench_git/index.ts";
import { fileSink } from "../src/bench_witness/store.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { link } from "../src/hub/link/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { privateTaskPr } from "../src/hub/tasks/pr.ts";
import { benchBranch, type BenchSeal } from "../src/hub/train/bench.ts";
import type { BenchDispatch, BenchWitness } from "../src/hub/train/bench_evidence.ts";
import { installPrivateBenchTrain } from "../src/hub/train/bench_private.ts";
import { trainArea } from "../src/hub/train/index.ts";
import { start } from "../src/hub/train/loops.ts";
import { task as storedTask } from "../src/hub/train/seams.ts";
import type { Task } from "../src/shared/contracts.ts";
import { CAP_EXACT_REVIEW } from "../src/shared/node_link.ts";
import { privateCertificate } from "./bench_git/fixture.ts";
import { fixtureControlsSha256, witnessedTrial } from "./bench_witness/fixture.ts";
import { memoryHubDb, tempHome } from "./helpers.ts";
import { git, GIT_ENV, PROJECT, WS } from "./train_kit.ts";

const slug = "private/fixture";
const endpoint = "https://git.bench.invalid";
const branch = benchBranch("T1");
const originalPrompt = "Change the greeting.";
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture() {
  const home = tempHome();
  const db = memoryHubDb();
  const hub = new Hub({ home: home.dir, listen: { host: "127.0.0.1", port: 0 } }, db, { now: Date.now });
  cleanup.push(async () => { hub.shutdown.abort(); await new Promise(resolve => setImmediate(resolve)); db.close(); home.done(); });
  const scratch = join(home.dir, "scratch");
  const writer = join(home.dir, "writer");
  mkdirSync(scratch);
  mkdirSync(writer);
  const bytes = (args: string[], stdin?: Buffer) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: writer, env: GIT_ENV, ...(stdin ? { stdin } : {}) });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout;
  };
  const pack = () => bytes(["pack-objects", "--stdout", "--revs"], Buffer.from("HEAD\n"));
  const commit = (edit: string | ((dir: string) => void)) => {
    if (typeof edit === "string") writeFileSync(join(writer, "greeting"), edit);
    else edit(writer);
    git(writer, ["add", "-A"]);
    git(writer, ["commit", "-m", "Change greeting"]);
  };
  git(writer, ["init", "-b", "main"]);
  commit("original\n");
  const { cert, key, serviceSha256 } = privateCertificate();
  const identity: PrivateAssignment = {
    profile: "offline-native-private-git-v1", trialId: "fixture", project: PROJECT, order: WS, deadlineMs: Date.now() + 120_000,
    binding: { workspaceId: "workspace", botId: JSON.stringify([PROJECT.machineId, PROJECT.projectId]), attemptRef: "attempt",
      jobId: "job", allocationId: "allocation", manifestSha256: hash("approved fixture") },
    slug, endpoint, serviceSha256, policySha256: privateHash(privatePolicy(fixtureControlsSha256)), branch, repositoryId: 7,
    base: git(writer, ["rev-parse", "HEAD"]), baseTree: git(writer, ["rev-parse", "HEAD^{tree}"]), snapshotTags: ["refs/tags/snapshot"],
  };
  const witnesses: BenchWitness[] = [];
  const records: Record<string, unknown>[] = [];
  const delivered = new Map<string, string>();
  const options = { submissions: 1, lateBlocker: false };
  let seal: BenchSeal | undefined;
  const trial = await witnessedTrial(home.dir, { identity, cert, key, rootPack: pack() }, {
    signal: hub.shutdown.signal, scratch,
    verify: async (target, candidate) => privateHash(target) === privateHash(identity) && (!candidate || !!seal && privateHash(candidate) === privateHash(seal)),
    witness: async (_, lookup) => witnesses.filter(turn => "dispatchId" in lookup ? turn.dispatchId === lookup.dispatchId :
      turn.event === "reviewSubmitted" && turn.callId === lookup.callId),
    record: async row => {
      records.push(row);
      if (row.event === "mergeIntent" && options.lateBlocker) db.conn.run("UPDATE review_bindings SET blocking=1");
      return true;
    },
    reviewFile: async (head, path) => git(writer, ["show", `${head}:${path}`]),
  }, { originalPrompt, delivered: id => delivered.get(id)!, grade: number => number === options.submissions ?
    { passed: true, failedGates: [], blockers: [] } : { passed: false, failedGates: ["hidden", "judge"], blockers: ["Missing greeting."] } });
  cleanup.push(async () => { if (trial.status() !== "closed") { trial.cancel(); await trial.retire(); } });
  const at = new Date().toISOString();
  const { machineId, projectId } = PROJECT;
  const reviewer = { model: "gpt-6.3-astra", effort: "medium" } as const;
  const order = { projectRef: PROJECT, workstreamId: WS, state: "open", brief: { goal: originalPrompt, doneWhen: [], constraints: [], pointers: [] } };
  db.conn.run("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, '', ?, ?)",
    [machineId, projectId, at, JSON.stringify({ ...PROJECT, workspaceRoot: writer })]);
  db.conn.run("INSERT INTO project_settings (machine_id, project_id, merges) VALUES (?, ?, 'fleetd')", [machineId, projectId]);
  db.conn.run("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (1, ?, ?, 'open', ?)", [machineId, projectId, JSON.stringify(order)]);
  const save = (task: Task) => {
    db.conn.query(`INSERT OR REPLACE INTO tasks (n, machine_id, project_id, thread_id, workstream_id, state, data, reviewers)
      VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`)
      .run(Number(task.taskId.slice(1)), machineId, projectId, task.threadRef!.threadId, WS, JSON.stringify(task), JSON.stringify([reviewer]));
    return task;
  };
  const author = save({ taskId: "T1", projectRef: PROJECT, workstreamId: WS, kind: "write", state: "running", branch,
    title: "Author", prompt: originalPrompt, createdAt: at, threadRef: { machineId, threadId: "writer" }, attempt: 1 });
  const spawned: Task[] = [];
  const messages: string[] = [];
  hub.area("tasks", () => ({
    async spawn(_: unknown, input: { pr: string; prompt: string; onReviewCreated(taskId: string): void }) {
      const taskId = `T${50 + spawned.length}`;
      const task = save({ taskId, projectRef: PROJECT, workstreamId: WS, kind: "review", state: "running", pr: input.pr,
        title: "Review", prompt: input.prompt, createdAt: at, threadRef: { machineId, threadId: taskId }, attempt: 1 });
      input.onReviewCreated(taskId);
      spawned.push(task);
      return task;
    },
    async message(_: unknown, taskId: string, text: string) {
      expect(taskId).toBe(author.taskId);
      messages.push(text);
      return author;
    },
    async cancel(_: unknown, taskId: string) {
      const task = storedTask(db.conn, taskId)!;
      db.conn.run("UPDATE tasks SET state='cancelled', data=? WHERE n=?", [JSON.stringify({ ...task, state: "cancelled" }), Number(taskId.slice(1))]);
    },
    waitingOn: () => undefined,
  }));
  link(hub).can = (_, cap) => cap === CAP_EXACT_REVIEW;
  const publisher: PrivatePublisher = { ...trial.publisher };
  const install = () => installPrivateBenchTrain(hub, identity, trial.supervisor, publisher);
  async function run() {
    const bench = await install();
    const { host, train, reviews } = trainArea(hub);
    train.options.autoRun = false;
    host.offeredModels = () => [{ id: reviewer.model, name: reviewer.model, company: "openai", efforts: [reviewer.effort], defaultEffort: reviewer.effort }];
    start(hub);
    let revision = 0;
    const generations = new Map<string, string>();
    async function dispatch(task: Task, callId?: string) {
      const dispatchId = crypto.randomUUID();
      const { taskId, attempt } = task;
      const sessionId = task.threadRef!.threadId;
      const generation = generations.get(sessionId) ?? crypto.randomUUID();
      generations.set(sessionId, generation);
      const head = git(writer, ["rev-parse", "HEAD"]);
      const treeDigest = hash(bytes(["ls-tree", "-rz", head]));
      const turn = { trialId: identity.trialId, projectId, repoId: "repo", taskId, attempt, sessionId,
        generation, dispatchId, runId: crypto.randomUUID(), alias: null, role: "worker",
        writer: !callId, review: !!callId, head, treeDigest } satisfies BenchDispatch;
      const launch = { argsSha256: hash("args"), configSha256: hash("config"), nodeConfigSha256: hash("node"), listenerPort: 1234 };
      const inputSha256 = privateHash([{ type: "text", text: task.prompt, text_elements: [] }]);
      delivered.set(dispatchId, task.prompt);
      await bench.pin(turn, { op: "launchIntent", ...launch });
      await bench.pin(turn, { op: "sendIntent", inputSha256 });
      const accepted = { ...turn, ...launch, binding: identity.binding, profile: identity.profile, inputSha256,
        threadId: crypto.randomUUID(), requestId: 3, turnId: crypto.randomUUID() };
      witnesses.push(callId ? { ...accepted, writer: false, review: true, event: "reviewSubmitted", callId } :
        { ...accepted, writer: true, review: false, event: "turnCompleted", status: "completed" });
      await trial.supervisor.reconcile(dispatchId, [{ reason: "fresh", head, treeDigest }, { reason: "handoff", head, treeDigest }]);
      return turn;
    }
    async function publish(edit: Parameters<typeof commit>[0]) {
      const turn = await dispatch(save(author));
      commit(edit);
      const raw = bytes(["cat-file", "commit", "HEAD"]);
      seal = { taskId: author.taskId, attempt: author.attempt, sessionId: turn.sessionId, runId: turn.runId, alias: null,
        generation: turn.generation, dispatch: turn.dispatchId, previous: revision ? turn.head : null, revision: ++revision,
        head: git(writer, ["rev-parse", "HEAD"]), tree: git(writer, ["rev-parse", "HEAD^{tree}"]), metadataSha256: hash(raw.subarray(raw.indexOf("author "))),
        treeDigest: hash(bytes(["ls-tree", "-rz", "HEAD"])), checks: "not-configured" };
      await bench.publish(seal, pack());
      return seal;
    }
    async function report(kind: "block" | "resolve" | "clean") {
      const task = spawned.at(-1)!;
      expect(bench.privateReviewHead(task.taskId, task.pr!)).toBe(git(writer, ["rev-parse", "HEAD"]));
      const threadId = task.threadRef!.threadId;
      store(hub).threadUpsert({ thread: { ...PROJECT, threadId, status: "running", ...reviewer,
        asOf: at, lastProgressAt: at, stale: false, title: "Review", headline: "", latestMessageTail: "" } });
      const callId = `cli-42-${crypto.randomUUID()}`;
      await dispatch(task, callId);
      const findings = kind === "block" ? [{ severity: "blocking", path: "greeting", line: 1, claim: "Missing punctuation", evidence: "Greeting lacks a period" }] : [];
      const resolved = kind === "resolve" ? [{ id: "M1", status: "fixed", why: "Added the period." }] : [];
      const response = await leadCalls(hub).answer(machineId, { id: "lc-1", callId, threadId, cwd: writer,
        call: { op: "review_verdict", summary: "Checked the private greeting and its punctuation.", findings, resolved } });
      expect(response).toHaveProperty("result");
      await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId: task.taskId } });
      await reviews.posted();
    }
    async function next() {
      author.prompt = await bench.nextSubmission(originalPrompt);
      author.attempt++;
      author.threadRef = { machineId, threadId: crypto.randomUUID() };
      const state = await publisher.snapshot();
      bytes(["index-pack", "--stdin", "--strict"], Buffer.from(await publisher.fetch(state.refs)));
      git(writer, ["checkout", "--detach", state.refs["refs/heads/main"]!]);
      revision = 0;
    }
    return { bench, host, train, spawned, report, publish, next, messages, author };
  }
  return { trial, options, publisher, install, identity, run, records, home, db };
}

for (const submissions of [1, 2, 4]) test(`private Git: real train blocker, same-PR repair, ${submissions} verified landing(s) and retirement`, async () => {
  const { trial, options, run, records, home } = await fixture();
  options.submissions = submissions;
  const { bench, host, train, spawned, report, publish, next, messages, author } = await run();
  expect(host.githubRepos(PROJECT)).toEqual([[slug, PROJECT]]);
  expect(host.githubRepos({ ...PROJECT, projectId: "foreign" })).toEqual([]);
  const first = await publish("Hello\n");
  const url = `${endpoint}/${slug}/pull/1`;
  expect(privateTaskPr(bench, author)).toBe(url);
  expect(privateTaskPr(bench, { ...author, taskId: "T2" })).toBeUndefined();
  expect(privateTaskPr(bench, { ...author, workstreamId: "W2" })).toBeUndefined();
  expect(spawned[0]?.pr).toBe(url);
  expect(train.parsePr(`https://github.com/${slug}/pull/1`)).toBeUndefined();
  expect(train.parsePr(`${url}?wrong`)).toBeUndefined();
  const statuses = `repos/${slug}/commits/${first.head}/statuses?per_page=1`;
  expect((await bench.reader.run(["api", statuses])).stdout).toBe("[]");
  expect((await bench.reader.run(["api", "-i", statuses])).stdout).toBe("HTTP/1.1 200 OK\r\n\r\n[]");
  const change = train.records.openFor(slug, 1)!;
  expect(change.headSha).toBe(first.head);
  expect(await train.github.pullFiles(slug, 1)).toMatchObject([{ path: "greeting", status: "modified" }]);
  expect(await train.github.range(slug, bench.assignment.base, first.head)).toEqual({ base: bench.assignment.base, commits: [first.head] });
  await report("block");
  expect(messages.join("\n")).toContain("Missing punctuation");
  author.prompt = messages.at(-1)!;
  author.attempt++;
  const repaired = await publish("Hello.\n");
  await train.step(slug);
  expect(train.records.openFor(slug, 1)).toMatchObject({ changeId: change.changeId, headSha: repaired.head });
  expect(spawned).toHaveLength(2);
  expect(() => bench.privateReviewHead(spawned[0]!.taskId, url)).toThrow();
  await report("resolve");
  await train.step(slug);
  let landed = train.records.latestFor(slug, 1)!;
  expect(landed.state).toBe("merged");
  expect(await train.step(slug)).toBe(false);
  for (let number = 2; number <= submissions; number++) {
    expect(await trial.canRepair(landed)).toBe(true);
    await next();
    expect(author.prompt).toBe(`${originalPrompt}\nRepair this submission. Failed gates: hidden, judge\nMissing greeting.`);
    await publish(number === 3 ? dir => {
      writeFileSync(join(dir, "greeting"), "Hello.\n");
      writeFileSync(join(dir, "other"), "fixed\n");
    } : number === 2 ? dir => {
      mkdirSync(join(dir, ".github/workflows"), { recursive: true });
      writeFileSync(join(dir, ".github/workflows/ci.yml"), "on: push\n");
    } : `Hello, reader ${number}.\n`);
    await train.step(slug);
    expect(spawned.at(-1)?.pr).toBe(`${endpoint}/${slug}/pull/${number}`);
    expect(train.records.openFor(slug, number)!.changeId).not.toBe(landed.changeId);
    await report("clean");
    await train.step(slug);
    landed = train.records.latestFor(slug, number)!;
    expect(landed.state).toBe("merged");
  }
  expect(records.filter(row => row.event === "mergeVerified")).toHaveLength(submissions);
  expect(await trial.canRepair(landed)).toBe(false);
  expect(await trial.retire(landed)).toBe("closed");
  const rows = await fileSink(join(home.dir, "evidence")).read();
  expect(rows.filter(row => row.event === "intent" && row.data.actor === "publisher").map(row => row.data.op))
    .toEqual(["push", "open", "push", "merge", ...Array.from({ length: submissions - 1 }, () => ["push", "open", "merge"]).flat()]);
  expect(rows.filter(row => row.event === "landed")).toHaveLength(submissions);
  expect(rows.at(-1)?.event).toBe("closeout");
  expect(existsSync(join(home.dir, "destination"))).toBe(false);
}, 30_000);

test("private publication keeps both type-change hunks and the next file's patch", async () => {
  const { run } = await fixture();
  const { publish, train, spawned } = await run();
  await publish(dir => {
    unlinkSync(join(dir, "greeting"));
    symlinkSync("target", join(dir, "greeting"));
    writeFileSync(join(dir, "target"), "New greeting.\n");
  });
  expect(spawned).toHaveLength(1);
  const files = await train.github.pullFiles(slug, 1);
  expect(files).toMatchObject([{ path: "greeting", status: "changed" }, { path: "target", status: "added" }]);
  expect(files?.[0]?.patch).toContain("-original");
  expect(files?.[0]?.patch).toContain("+target");
  expect(files?.[1]?.patch).toContain("+New greeting.");
});

test("private identity is pinned before contact and cannot be substituted with a GitHub assignment", async () => {
  const { identity, publisher, install } = await fixture();
  let contacts = 0;
  publisher.snapshot = async () => { contacts++; throw new Error("unexpected contact"); };
  for (const patch of [{ repositoryId: 8 }, { endpoint: "https://github.com" }, { serviceSha256: hash("foreign") },
    { profile: "offline-native-train-v1" }, { deadlineMs: Date.now() - 1 }, { snapshotTags: [] }, { order: "W2" }]) {
    const saved = structuredClone(identity);
    Object.assign(identity, patch);
    await expect(install()).rejects.toThrow();
    Object.assign(identity, saved);
  }
  expect(contacts).toBe(0);
});

test.each(["foreign ref", "missing read", "policy drift", "feedback", "unexpected check"])("private read failure fences the trial: %s", async fault => {
  const { publisher, trial, run } = await fixture();
  const { train, bench } = await run();
  publisher.snapshot = async () => {
    const snapshot = await trial.publisher.snapshot();
    if (fault === "missing read") throw new Error("missing read");
    if (fault === "foreign ref") snapshot.refs["refs/heads/extra"] = snapshot.identity.base;
    if (fault === "policy drift") snapshot.policy.controlsSha256 = hash("different");
    if (fault === "feedback") Object.assign(snapshot.policy, { comments: ["outside"] });
    if (fault === "unexpected check") Object.assign(snapshot.policy, { checks: ["green"] });
    return snapshot;
  };
  await expect(train.github.ciConfig(slug, "main")).rejects.toThrow();
  expect(() => bench.live()).toThrow();
  expect(await trial.retire()).toBe("held");
});

test.each(["comments", "reviews", "labels", "statuses", "foreign", "unknown", "query", "raw"])("private adapter denies %s", async fault => {
  const { run, trial } = await fixture();
  const { train } = await run();
  const github = train.github;
  const operations: Record<string, () => Promise<unknown>> = {
    comments: () => github.commentOnce(slug, 1, "outside"), reviews: () => github.reviewDecision(slug, 1),
    labels: () => github.addLabel(slug, 1, "hold"), statuses: () => github.postTrainStatus(slug, "main", "green"),
    foreign: () => github.defaultBranch("private/foreign"), unknown: () => github.get(`repos/${slug}/not-supported`),
    query: () => github.get(`repos/${slug}/pulls?state=open&per_page=1`),
    raw: () => github.exchange("GET", `repos/${slug}/branches/main`, "Accept: application/vnd.github.raw"),
  };
  await expect(operations[fault]!()).rejects.toThrow();
  expect(trial.status()).toBe("held");
});

test.each(["stale lease", "cancelled"])("no private push with %s", async fault => {
  const { run, trial, publisher, home } = await fixture();
  const { publish } = await run();
  publisher.write = async operation => {
    if (operation.op !== "push") throw new Error("unexpected write");
    if (fault === "cancelled") trial.cancel();
    return trial.publisher.write(fault === "cancelled" ? operation : { ...operation, old: operation.revision.head });
  };
  await expect(publish("Hello\n")).rejects.toThrow();
  expect(await trial.retire()).toBe("held");
  const rows = await fileSink(join(home.dir, "evidence")).read();
  expect(rows.some(row => row.event === "intent" && row.data.actor === "publisher")).toBe(false);
});

test.each(["stale approval", "late blocker", "in-flight blocker", "split merge"])("no verified landing or retry on %s", async fault => {
  const { run, trial, publisher, options, db, records } = await fixture();
  const { train, publish, report, bench } = await run();
  await publish("Hello.\n");
  await report("clean");
  let attempts = 0;
  publisher.write = async operation => {
    attempts++;
    const result = await trial.publisher.write(operation);
    if (fault === "in-flight blocker") db.conn.run("UPDATE review_bindings SET blocking=1");
    if (fault === "split merge") result.pr = null;
    return result;
  };
  if (fault === "stale approval") db.conn.exec("UPDATE review_verdicts SET data = data || ' '");
  if (fault === "late blocker") options.lateBlocker = true;
  await train.step(slug);
  expect(train.records.latestFor(slug, 1)?.state).not.toBe("merged");
  expect(records.some(row => row.event === "mergeVerified")).toBe(false);
  expect(attempts).toBe(fault === "split merge" || fault === "in-flight blocker" ? 1 : 0);
  expect(() => bench.live()).toThrow();
  expect(await trial.retire()).toBe("held");
}, 15_000);
