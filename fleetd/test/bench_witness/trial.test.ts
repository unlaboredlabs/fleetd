import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateHash, privatePolicy, type PrivateAssignment } from "../../src/bench_git/index.ts";
import { startPrivateTrial, type TrialOptions } from "../../src/bench_witness/index.ts";
import { sha256, type Payload } from "../../src/bench_witness/store.ts";
import { PromptSet } from "../../src/hub/prompts/set.ts";
import type { Change } from "../../src/shared/contracts.ts";
import { RETRY_MESSAGE } from "../../src/shared/sessions.ts";
import { privateCertificate } from "../bench_git/fixture.ts";
import { fixtureControlsSha256, witnessOptions } from "./fixture.ts";

const said = (text: string) => privateHash([{ type: "text", text, text_elements: [] }]);
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const action of cleanup.splice(0).reverse()) await action(); });

async function setup(configure?: (options: TrialOptions) => void, rounds = 1) {
  const root = mkdtempSync(join(tmpdir(), "witness-"));
  cleanup.push(async () => rmSync(root, { force: true, recursive: true }));
  const scratch = join(root, "scratch");
  mkdirSync(scratch);
  const cwd = join(root, "source");
  mkdirSync(cwd);
  function git(args: string[], input?: string | Uint8Array) {
    const result = Bun.spawnSync(["/usr/bin/git", "-c", "user.name=devbox", "-c", "user.email=test@example.invalid", ...args],
      { cwd, stdin: input ? Buffer.from(input) : "ignore", env: { PATH: "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" } });
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout;
  }
  const text = (args: string[], input?: string) => git(args, input).toString().trim();
  git(["init", "--bare", "--template=", "."]);
  const pack = (head: string) => git(["pack-objects", "--revs", "--stdout"], `${head}\n`);
  const baseTree = text(["mktree"]);
  const base = text(["commit-tree", baseTree, "-m", "root"]);
  const certificate = privateCertificate();
  const branch = "fleetd/T1-bench";
  const project = { machineId: "devbox", projectId: "project" };
  const identity: PrivateAssignment = {
    profile: "offline-native-private-git-v1", trialId: "case", project, order: "order", deadlineMs: Date.now() + 60_000,
    binding: { workspaceId: "ws", botId: JSON.stringify(["devbox", "project"]), attemptRef: "attempt", jobId: "job",
      allocationId: "allocation", manifestSha256: privateHash("manifest") },
    slug: "bench/case", endpoint: "https://git.bench.invalid", serviceSha256: certificate.serviceSha256,
    repositoryId: 7, policySha256: privateHash(privatePolicy(fixtureControlsSha256)), base, baseTree, snapshotTags: ["refs/tags/input"], branch,
  };
  const cancel = new AbortController();
  const prompt = "Fix it.\nRepair this submission. Failed gates: judge\nCheck Ω.\nAgain.";
  const continued = new Set<string>();
  const options = await witnessOptions(root, { ...certificate, identity, rootPack: pack(base) }, {
    scratch, signal: cancel.signal, verify: async () => true, record: async () => true, witness: async () => [], reviewFile: async () => null,
  }, {
    originalPrompt: "Fix it.", delivered: id => continued.has(id) ? RETRY_MESSAGE : prompt,
    grade: submission => submission < rounds ? { passed: false, failedGates: ["judge"], blockers: ["Check Ω.\nAgain."] } :
      { passed: true, failedGates: [], blockers: [] },
  });
  configure?.(options);
  const trial = await startPrivateTrial(options);
  cleanup.push(async () => { if (trial.status() !== "closed") await trial.retire(); });
  const { supervisor, publisher } = trial;
  const record = (submission: number, event: string, data: Payload = {}) => supervisor.record({ ...identity, submission, event, ...data });
  async function submit(number = 1, fault?: "retry" | "input" | "retry-input"): Promise<Change> {
    await supervisor.verify(identity);
    await record(number, "mirrorVerified");
    const { refs } = await publisher.snapshot();
    const main = refs["refs/heads/main"]!;
    git(["index-pack", "--strict", "--stdin"], await publisher.fetch(refs));
    const dispatch = `dispatch-${number}`;
    const writerGeneration = crypto.randomUUID();
    const run = crypto.randomUUID();
    async function pin(dispatchId: string, writer: boolean, head: string, continues?: string) {
      const generation = writer ? writerGeneration : crypto.randomUUID();
      const treeDigest = privateHash(head);
      const dispatch = { trialId: identity.trialId, projectId: project.projectId, dispatchId, generation, head, treeDigest, writer, review: !writer,
        runId: writer ? run : crypto.randomUUID(), alias: continues ? crypto.randomUUID() : null };
      if (continues) continued.add(dispatchId);
      const inputSha256 = continues ? said(fault === "retry-input" ? prompt : RETRY_MESSAGE) :
        number > 1 && writer ? said(fault === "input" ? prompt + " diagnostics" : prompt) : privateHash(dispatch);
      await record(number, "launchIntent", { dispatch, argsSha256: privateHash("args"), configSha256: privateHash("config"),
        nodeConfigSha256: privateHash("node"), listenerPort: 0, ...(continues ? { continues } : {}) });
      await record(number, "sendIntent", { dispatch, inputSha256 });
      await supervisor.reconcile(dispatchId, [{ reason: continues ? "reuse" : "fresh", head, treeDigest }, { reason: "handoff", head, treeDigest }]);
      return { dispatchId, generation, inputSha256 };
    }
    const failed = fault === "retry" || fault === "retry-input" ? await pin("first-send", true, main) : undefined;
    const turn = await pin(dispatch, true, main, failed?.dispatchId);
    const blob = text(["hash-object", "-w", "--stdin"], `change ${number}`);
    const tree = text(["mktree"], `100644 blob ${blob}\tfile\n`);
    const head = text(["commit-tree", tree, "-p", main, "-m", `round ${number}`]);
    const revision = { head, tree, treeDigest: sha256(git(["ls-tree", "-rz", head])),
      metadataSha256: sha256(git(["cat-file", "commit", head]).subarray(`tree ${tree}\nparent ${main}\n`.length)) };
    const seal = { ...revision, revision: 1, previous: null, taskId: "T1", sessionId: "session", runId: "run", attempt: 1,
      alias: null, generation: turn.generation, dispatch, checks: "passed" as const };
    await supervisor.verify(identity, seal);
    await record(number, "revisionIntent", { branch, seal, number: 0, turn });
    await publisher.write({ op: "push", branch, revision, pack: pack(head), old: refs[`refs/heads/${branch}`] ?? null, submission: number });
    await record(number, "pullIntent", { branch, revision: 1, head });
    await publisher.write({ op: "open", branch, submission: number, head });
    const published = { number, branch, ...revision };
    await record(number, "revisionVerified", { revision: 1, ...published });
    const changeId = `change-${number}`;
    const patchId = `patch-${number}`;
    await record(number, "reviewAccepted", { number, revision: 1, head, changeId, reportId: number, disposition: "approved",
      turn: await pin(`review-${number}`, false, head), patchId, callId: `call-${number}`, round: 1,
      argsSha256: privateHash("report"), verdictSha256: privateHash("verdict") });
    const merge = { ...published, method: "squash", chain: [{ revision: 1, head, dispatch, reportIds: [number] }] };
    await record(number, "mergeIntent", merge);
    const result = await publisher.write({ op: "merge", number, submission: number, head, tree, base: main, method: "squash" });
    const merged = result.pr!.merged!;
    await record(number, "mergeVerified", { ...merge, merged, parents: [main] });
    const now = new Date().toISOString();
    return { changeId, patchId, branch, repo: identity.slug, state: "merged", headSha: head, mergedSha: merged, prNumber: number,
      prUrl: `${identity.endpoint}/${identity.slug}/pull/${number}`, workstreamId: identity.order, projectRef: project, reviews: [],
      createdAt: now, updatedAt: now };
  }
  return { trial, options, submit, root, record, cancel };
}

test("four independent landings use one clock, retain each grade, and retire once", async () => {
  const { trial, options, submit, root } = await setup(undefined, 4);
  for (let number = 1; number <= 4; number++) {
    const change = await submit(number);
    expect(trial.status()).toBe("fenced");
    expect(await trial.canRepair(change)).toBe(number < 4);
    if (number < 4) {
      const next = await trial.supervisor.nextSubmission(change);
      expect(next.base).toBe(change.mergedSha!);
    } else expect(await trial.retire(change)).toBe("closed");
  }
  const rows = await options.sink.read();
  expect(rows.filter(row => row.event === "submissionStart").map(row => row.data.deadlineMs)).toEqual(Array(4).fill(options.identity.deadlineMs));
  expect(rows.filter(row => row.event === "landed")).toHaveLength(4);
  expect(rows.filter(row => row.event === "repairDelivered")).toHaveLength(3);
  expect(rows.filter(row => row.event === "grade").map(row => row.data.passed)).toEqual([false, false, false, true]);
  for (const [index, row] of rows.entries()) {
    expect(row.previous).toBe(index > 0 ? privateHash(rows[index - 1]) : null);
    if (row.event !== "result") continue;
    expect(row.data.intentSha256).toBe(privateHash(rows[index - 2]));
    expect(row.data.ackSha256).toBe(privateHash(rows[index - 1]));
  }
  expect(rows.slice(-2).map(row => row.event)).toEqual(["retirement", "closeout"]);
  const raw = await options.sink.readRetained("raw-ledger");
  const ledger = Buffer.from(raw).toString().trimEnd().split("\n").map(line => JSON.parse(line));
  expect(ledger[0].identity).toEqual(options.identity);
  expect(ledger.filter(row => row.prepared)).toHaveLength(13);
  expect(ledger.filter(row => row.casAtMs)).toHaveLength(4);
  expect(ledger.at(-1).data.op).toBe("destroy");
  expect(JSON.parse(Buffer.from(await options.sink.readRetained("destruction")).toString())).toMatchObject({
    result: { event: "result", data: { intentSha256: privateHash(ledger.at(-1)), ok: true } },
  });
  expect(existsSync(options.host.scratch) || existsSync(options.directory)).toBeFalse();
  expect(existsSync(join(root, "evidence", "snapshot-4"))).toBeTrue();
}, 20_000);

test.each(["reconcile", "readback", "captureLedger"])("missing independent %s receipt holds the trial", async fault => {
  let graded = false;
  let archived = false;
  const { trial, options, submit } = await setup(config => {
    const grade = config.grade;
    config.grade = (...args) => { graded = true; return grade(...args); };
    if (fault === "reconcile") config.reconcile = async () => { throw new Error("Missing durable turn"); };
    if (fault === "readback") config.readback = async () => {
      for (const name of ["change-1", "snapshot-1", "readback-1"]) await config.sink.readRetained(name);
      archived = true;
      return 0;
    };
    if (fault === "captureLedger") config.captureLedger = async () => privateHash("wrong ledger");
  });
  if (fault === "reconcile") await expect(submit()).rejects.toThrow();
  else expect(await trial.retire(await submit())).toBe("held");
  expect(trial.status()).toBe("held");
  expect(archived).toBe(fault === "readback");
  expect(graded).toBe(fault === "captureLedger");
  expect(existsSync(options.directory)).toBeTrue();
  expect((await options.sink.read()).some(row => row.event === "closeout")).toBeFalse();
});

test.each(["generation-writer", "ABCDEF12-3456-4789-ABCD-EF1234567890"])("witness refuses non-canonical generation %s", async generation => {
  const { trial, options, record } = await setup();
  const { identity } = options;
  await trial.supervisor.verify(identity);
  await record(1, "mirrorVerified");
  const dispatch = { trialId: identity.trialId, projectId: identity.project.projectId, dispatchId: crypto.randomUUID(),
    generation, head: identity.base, writer: true, review: false };
  await expect(record(1, "launchIntent", { dispatch, argsSha256: privateHash("args"), configSha256: privateHash("config"),
    nodeConfigSha256: privateHash("node"), listenerPort: 1234 })).rejects.toThrow();
  expect(await trial.retire()).toBe("held");
  expect((await options.sink.read()).some(row => row.event === "launchIntent")).toBeFalse();
});

test.each(["ack", "gap", "drift", "feedback", "cancel"])("%s fences the publisher and preserves the prefix", async fault => {
  const { options, trial, root, submit, cancel, record } = await setup();
  const append = options.sink.append;
  options.sink.append = async row => {
    if (row.event === "ack") {
      if (fault === "ack") return "";
      if (fault === "cancel") cancel.abort();
    }
    return append(row);
  };
  if (fault === "gap") truncateSync(join(root, "evidence", "events.jsonl"), 100);
  if (fault === "drift") {
    const controls = await options.custody.measure();
    options.custody.measure = async () => ({ ...controls, routes: privateHash("drift") });
  }
  await expect(fault === "feedback" ? record(1, "comment") : submit()).rejects.toThrow();
  expect(await trial.retire()).toBe("held");
  expect(trial.supervisor.signal.aborted).toBeTrue();
  expect(existsSync(options.directory)).toBeTrue();
  if (fault === "ack" || fault === "cancel") {
    const snapshot = await Bun.file(join(root, "evidence", "held-snapshot")).json();
    expect(snapshot.events).toHaveLength(2);
    expect(snapshot.refs[`refs/heads/${options.identity.branch}`]).toBeUndefined();
  }
  await expect(trial.publisher.snapshot()).rejects.toThrow();
});

test("no bootstrap or principal without an independent control ack", async () => {
  let destination = "";
  await expect(setup(options => {
    destination = options.directory;
    const retain = options.sink.retain;
    options.sink.retain = async (name, value) => name === "control-1-ack" ? "" : retain(name, value);
  })).rejects.toThrow();
  expect(destination).not.toBe("");
  expect(existsSync(destination)).toBeFalse();
});

test.each(["retry", "input"] as const)("no new publication after mismatched repair %s", async fault => {
  const { trial, options, submit } = await setup(config => {
    const deliver = config.delivered;
    config.delivered = async id => id === "first-send" ? "extra feedback" : deliver(id);
  }, 2);
  await trial.supervisor.nextSubmission(await submit());
  await expect(submit(2, fault)).rejects.toThrow();
  expect(await trial.retire()).toBe("held");
  const rows = await options.sink.read();
  expect(rows.some(row => row.submission === 2 && row.event === "intent")).toBeFalse();
  if (fault === "input") expect(rows.some(row => row.submission === 2 && row.event === "sendIntent")).toBeFalse();
});

test.each(["input", "delivery", "valid"])("check the publishing repair retry: %s", async fault => {
  const measured: string[] = [];
  const { trial, options, submit } = await setup(config => {
    const deliver = config.delivered;
    config.delivered = async id => {
      measured.push(id);
      return await deliver(id) + (fault === "delivery" && id === "dispatch-2" ? " diagnostics" : "");
    };
  }, 2);
  await trial.supervisor.nextSubmission(await submit());
  const retry = submit(2, fault === "input" ? "retry-input" : "retry");
  if (fault === "valid") {
    expect(await trial.retire(await retry)).toBe("closed");
  } else {
    await expect(retry).rejects.toThrow();
    expect(await trial.retire()).toBe("held");
  }
  const rows = (await options.sink.read()).filter(row => row.submission === 2);
  expect(rows.filter(row => row.event === "repairDelivered").map(row => row.data.dispatchId)).toEqual(["first-send"]);
  expect(measured).toEqual(fault === "input" ? ["first-send"] : ["first-send", "dispatch-2"]);
  if (fault === "input") expect(rows.filter(row => row.event === "sendIntent")).toHaveLength(1);
  if (fault !== "valid") expect(rows.some(row => row.event === "intent")).toBeFalse();
});

/** A writer's first dispatch, sent, and a second that carries it on unless `change` or `turn` says otherwise. */
async function carriedOn() {
  const { trial, options, record } = await setup();
  const { identity } = options;
  await trial.supervisor.verify(identity);
  await record(1, "mirrorVerified");
  const pins = { argsSha256: privateHash("args"), configSha256: privateHash("config"), nodeConfigSha256: privateHash("node"), listenerPort: 1234 };
  const checks = (reason: "fresh" | "reuse") => [reason, "handoff" as const].map(reason => ({ reason, head: identity.base, treeDigest: privateHash("tree") }));
  const turn = (change: Payload = {}) => ({ trialId: identity.trialId, projectId: identity.project.projectId, dispatchId: crypto.randomUUID(),
    generation, sessionId: "writer", taskId: "T1", attempt: 1, runId, alias: null, head: identity.base, treeDigest: privateHash("tree"),
    writer: true, review: false, ...change });
  const generation = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const launch = (dispatch: Payload, continues?: string) => record(1, "launchIntent", { dispatch, ...pins, ...(continues ? { continues } : {}) });
  const send = (dispatch: Payload, text: string) => record(1, "sendIntent", { dispatch, inputSha256: said(text) });
  const first = turn();
  await launch(first);
  await send(first, "Fix it.");
  const over = (dispatch: Payload, reason: "fresh" | "reuse" = "fresh") => trial.supervisor.reconcile(String(dispatch.dispatchId), checks(reason));
  return { trial, options, first, turn, launch, send, over };
}

test.each(["its own run", "a new run after a limit"])("a failed dispatch is carried on once, by %s, and that one may be carried on again", async how => {
  const { trial, options, first, turn, launch, send, over } = await carriedOn();
  await over(first);
  const next = () => turn(how === "its own run" ? { alias: crypto.randomUUID() } : { runId: crypto.randomUUID() });
  const second = next();
  const third = next();
  const text = how === "its own run" ? "Continue where you left off." : "Continue where you left off; the usage limit has reset.";
  await launch(second, first.dispatchId);
  await send(second, text);
  await over(second, "reuse");
  await launch(third, second.dispatchId);
  await send(third, text);
  await over(third, "reuse");
  expect(trial.status()).toBe("active");
  const rows = await options.sink.read();
  expect(rows.filter(row => row.event === "launchIntent").map(row => row.data.continues)).toEqual([undefined, first.dispatchId, second.dispatchId]);
});

const note = { cause: "OpenAI was overloaded", doing: "bun test greeting", used: "0 of 3 recoveries used" };
const failed = ({ trial, options: { identity } }: Awaited<ReturnType<typeof carriedOn>>, dispatchId: unknown) => trial.supervisor.acknowledge({
  identitySha256: privateHash(identity), event: "dispatchFailed", atMs: Date.now(), data: { dispatchId, next: "recover", note } });

test.each([["the note its failure was recorded with", 0], ["a note with another word", 1], ["a limit's words", 2]])("a dispatch the hub's own recovery carries on is sent %s", async (_name, which) => {
  const carried = await carriedOn();
  const { trial, first, turn, launch, send, over } = carried;
  const said = PromptSet.defaults().render("task.recover", note);
  await failed(carried, first.dispatchId);
  await over(first);
  const second = turn({ runId: crypto.randomUUID() });
  await launch(second, first.dispatchId);
  const sending = send(second, [said, said.replace("cut off", "ended"), "Continue where you left off; the usage limit has reset."][which]!);
  if (which) await expect(sending).rejects.toThrow();
  else await sending;
  expect(trial.status()).toBe(which ? "held" : "active");
});

test("a recovery note without its recorded failure, or for an unknown dispatch, is refused", async () => {
  const { trial, first, turn, launch, send, over } = await carriedOn();
  await over(first);
  const second = turn({ runId: crypto.randomUUID() });
  await launch(second, first.dispatchId);
  await expect(send(second, PromptSet.defaults().render("task.recover", note))).rejects.toThrow();
  const other = await carriedOn();
  await expect(failed(other, crypto.randomUUID())).rejects.toThrow();
  expect([trial.status(), other.trial.status()]).toEqual(["held", "held"]);
});

test.each(["another session's", "another generation's", "an already continued", "an unknown", "a dispatch not yet over", "another head's",
  "another run's with an alias", "the same run without an alias", "no"])("the owner refuses a dispatch in a used checkout that names %s dispatch", async fault => {
  const { trial, first, turn, launch, send, over } = await carriedOn();
  if (fault !== "a dispatch not yet over") await over(first);
  const alias = crypto.randomUUID();
  if (fault === "an already continued") {
    const second = turn({ alias: crypto.randomUUID() });
    await launch(second, first.dispatchId);
    await send(second, "Continue where you left off.");
    await over(second, "reuse");
  }
  const change = ({ "another session's": { alias, sessionId: "other" }, "another generation's": { alias, generation: crypto.randomUUID() },
    "another head's": { alias, head: "c".repeat(40) }, "another run's with an alias": { alias, runId: crypto.randomUUID() },
    "the same run without an alias": {} } as Record<string, Payload>)[fault] ?? { alias };
  const named = fault === "no" ? undefined : fault === "an unknown" ? crypto.randomUUID() : first.dispatchId;
  await expect(launch(turn(change), named)).rejects.toThrow();
  expect(trial.status()).toBe("held");
});

test.each([["carried on", "Fix it."], ["carried on", "Continue where you left off"], ["first", "Continue where you left off."],
  ["first", "Continue where you left off; the usage limit has reset."]])("a %s dispatch may not be sent %p", async (which, text) => {
  const { trial, first, turn, launch, send, over } = await carriedOn();
  await over(first);
  const next = which === "first" ? turn({ generation: crypto.randomUUID(), sessionId: "next" }) : turn({ alias: crypto.randomUUID() });
  await launch(next, which === "first" ? undefined : first.dispatchId);
  await expect(send(next, text)).rejects.toThrow();
  expect(trial.status()).toBe("held");
});

test("the owner reconciles a carried-on dispatch only by a check of the kept checkout", async () => {
  const { trial, first, turn, launch, send, over } = await carriedOn();
  await over(first);
  const next = turn({ alias: crypto.randomUUID() });
  await launch(next, first.dispatchId);
  await send(next, "Continue where you left off.");
  await expect(over(next, "fresh")).rejects.toThrow();
  expect(trial.status()).toBe("held");
});

test("cancellation hands off isolation and reconciliation without destructive retirement", async () => {
  const calls: string[] = [];
  const { trial, cancel, options } = await setup(({ custody }) => {
    const reconcile = custody.reconcile;
    custody.quarantine = async identitySha256 => {
      calls.push("isolate");
      return { identitySha256, revoked: true, routesStopped: true, hubStopped: true, copiesIsolated: true };
    };
    custody.reconcile = async history => { calls.push("reconcile"); return reconcile(history); };
  });
  cancel.abort();
  expect(await trial.retire()).toBe("held");
  expect(calls).toEqual(["isolate", "reconcile"]);
  expect(existsSync(options.directory)).toBeTrue();
});

test("an unacknowledged first revision intent leaves zero verified revisions", async () => {
  const { trial, submit, options } = await setup(({ host }) => { host.record = async row => row.event !== "revisionIntent"; });
  await expect(submit()).rejects.toThrow();
  expect(await trial.retire()).toBe("held");
  expect((await options.sink.read()).at(-1)).toMatchObject({ event: "transferUnknown", data: { revision: 0 } });
});

test.each(["repairable", "archive", "export"])("no destruction or clean closeout on %s", async fault => {
  const { trial, submit, options, root } = await setup(({ custody }) => {
    if (fault === "export") custody.export = async history => ({ history, sourcesSha256: privateHash("partial") });
  }, fault === "export" ? 1 : 2);
  let change = await submit();
  if (fault === "archive") {
    await trial.supervisor.nextSubmission(change);
    change = await submit(2);
  }
  expect(await trial.canRepair(change)).toBe(fault === "repairable");
  if (fault === "archive") truncateSync(join(root, "evidence", "snapshot-1"), 0);
  expect(await trial.retire(change)).toBe("held");
  expect(existsSync(options.directory)).toBeTrue();
  expect((await options.sink.read()).some(row => row.event === "closeout")).toBeFalse();
});

test.each(["missing closeout", "late effect", "split merge", "extra feedback", "fifth"])("hold: %s", async fault => {
  const { trial, submit, options, root } = await setup(config => {
    if (fault === "missing closeout") config.custody.reconcile = async () => { throw Error("lost receipt"); };
    if (fault === "extra feedback") {
      const grade = config.grade;
      config.grade = async (...args) => ({ ...await grade(...args), diagnostics: "unexpected" });
    }
  }, fault === "fifth" ? 5 : 1);
  if (fault === "fifth") {
    for (let number = 1; number < 4; number++) await trial.supervisor.nextSubmission(await submit(number));
    await expect(trial.supervisor.nextSubmission(await submit(4))).rejects.toThrow();
  } else {
    const change = await submit();
    if (fault === "split merge") {
      const git = Bun.spawnSync(["/usr/bin/git", "update-ref", "refs/heads/main", options.identity.base], { cwd: join(options.directory, "repo.git") });
      expect(git.exitCode).toBe(0);
    }
    if (fault === "late effect") {
      expect(await trial.retire(change)).toBe("closed");
      await expect(trial.publisher.write({ op: "open", branch: change.branch, head: change.headSha, submission: 1 })).rejects.toThrow();
    } else expect(await trial.retire(change)).toBe("held");
  }
  expect(trial.status()).toBe("held");
  expect(existsSync(join(root, "evidence", "service-1"))).toBeTrue();
}, 20_000);
