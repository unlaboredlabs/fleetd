import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub/api/hub.ts";
import { renewNow } from "../src/hub/github_app/sessions.ts";
import { LeadCalls } from "../src/hub/lead_calls/index.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import { benchBranch, BenchTrain, type BenchAssignment, type BenchSeal } from "../src/hub/train/bench.ts";
import { BODY, TITLE, type Request } from "../src/hub/train/bench_mirror.ts";
import type { ApiCall } from "../src/hub/train/gh_api.ts";
import { Train } from "../src/hub/train/service.ts";
import { git, GIT_ENV, Kit, PROJECT, REPO, WS } from "./train_kit.ts";

const slug = "unlabored-bench/bench-fixture-p-abcdef";
const branch = benchBranch("T1");
const kits: Kit[] = [];
afterEach(() => { for (const kit of kits.splice(0)) kit.done(); });
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function fixture(ownerSlug = slug) {
  const kit = new Kit();
  kits.push(kit);
  const { host, gh, origin, clone } = kit;
  gh.noCi = true;
  const assignment: BenchAssignment = {
    profile: "offline-native-train-v1", trialId: "fixture", project: PROJECT, order: WS, deadlineMs: Date.now() + 60_000,
    binding: { workspaceId: "workspace", botId: JSON.stringify([PROJECT.machineId, PROJECT.projectId]), attemptRef: "attempt",
      jobId: "job", allocationId: "allocation", manifestSha256: "a".repeat(64) },
    slug: ownerSlug, repositoryId: 7, base: gh.headOf("main")!, baseTree: git(origin, ["rev-parse", "main^{tree}"]), snapshotTags: ["refs/tags/v3.2.0.dev0"],
  };
  host.githubRepos = () => [[slug, PROJECT]];
  host.tasks.set("T1", { taskId: "T1", projectRef: PROJECT, workstreamId: WS, kind: "write", state: "running" });
  host.branches.set("T1", branch);
  const records: Record<string, unknown>[] = [];
  const calls: ApiCall[] = [];
  const writes: string[] = [];
  const rules: string[] = [];
  const tags = [...assignment.snapshotTags];
  const faults = { rulesStatus: 0, planless: false, truncated: false, checkRun: "", statusSha: "", rejectIntent: false };
  const generated = { fault: "", merge: "", pending: [] as string[] };
  const abort = new AbortController();
  const request: Request = async call => {
    calls.push(call);
    const path = call.path.slice(`repos/${slug}`.length);
    const answer = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "", exitCode: 0 });
    const repo = { id: 7, full_name: slug };
    const head = gh.headOf(branch);
    const main = gh.headOf("main");
    const pull = gh.pulls.get(1);
    if (call.method === "POST" && path === "/pulls") {
      writes.push("open");
      gh.pulls.set(1, { repo: slug, branch, title: TITLE, body: BODY, base: "main", state: "open", draft: false, merged: false, comments: [], labels: [] });
      return answer({ number: 1 });
    }
    if (call.method === "PUT" && path === "/pulls/1/merge" && pull && head && main) {
      writes.push("merge");
      expect(Object.fromEntries(call.fields)).toEqual({ sha: head, merge_method: "squash", commit_title: TITLE, commit_message: BODY });
      const merged = git(origin, ["commit-tree", `${head}^{tree}`, "-p", main, "-m", TITLE]);
      git(origin, ["update-ref", "refs/heads/main", merged, main]);
      Object.assign(pull, { state: "closed", merged: true, mergeSha: merged });
      return answer({ merged: true, sha: merged });
    }
    if (!call.include) {
      if (!path) return answer({ ...repo, private: true, archived: false, default_branch: "main" });
      if (path === "/branches/main") return answer({ protected: false, commit: { sha: main } });
      if (path.startsWith("/rulesets")) return faults.rulesStatus ? { exitCode: 1, stderr: `HTTP ${faults.rulesStatus}`, stdout: "[]" } : answer(rules);
      if (path === "/rules/branches/main" && faults.planless) return { exitCode: 1, stderr: "HTTP 403",
        stdout: JSON.stringify({ message: "Upgrade to GitHub Pro or make this repository public to enable this feature." }) };
      if (path === "/git/matching-refs/") {
        const refs = [
          ...["main", ...(head ? [branch] : [])].map(ref => ({ ref: `refs/heads/${ref}`, object: { sha: gh.headOf(ref), type: "commit" } })),
          ...tags.map(ref => ({ ref, object: { sha: assignment.base, type: "commit" } })),
        ];
        if (pull && head && main) {
          refs.push({ ref: "refs/pull/1/head", object: { sha: generated.fault === "head" ? main : head, type: "commit" } });
          if (generated.fault === "foreign") refs.push({ ref: "refs/pull/2/head", object: { sha: head, type: "commit" } });
          if (!pull.merged) {
            if (!generated.pending.length) generated.merge = generated.fault === "parents" ? head : git(origin, ["commit-tree",
              `${generated.fault === "tree" ? main : head}^{tree}`, "-p", main, "-p", head, "-m", "test merge"]);
            refs.push({ ref: "refs/pull/1/merge", object: { sha: generated.merge, type: "commit" } });
          }
        }
        return answer(refs);
      }
      if (path.startsWith("/git/commits/")) {
        const sha = path.split("/").at(-1)!;
        return answer({ sha, tree: { sha: git(origin, ["rev-parse", `${sha}^{tree}`]) },
          parents: git(origin, ["log", "-1", "--format=%P", sha]).split(" ").filter(Boolean).map(parent => ({ sha: parent })) });
      }
      if (path.startsWith("/git/trees/")) return answer({ truncated: faults.truncated, tree: [{ path: "README.md" }] });
      if (path.includes("check-runs")) {
        const runs = faults.checkRun ? [{ name: faults.checkRun, conclusion: "success" }] : [];
        return answer({ total_count: runs.length, check_runs: runs });
      }
      if (path === `/commits/${faults.statusSha}/statuses?per_page=1`) return answer([{ context: "fleetd/train", state: "success" }]);
      if (path.includes("/actions/workflows")) return answer({ total_count: 0, workflows: [] });
      if (path.startsWith("/pulls?")) return answer(pull ? [{ number: 1 }] : []);
      if (path === "/pulls/1" && pull) return answer({ ...gh.pullJson(1, pull), comments: 0, review_comments: 0,
        merge_commit_sha: pull.merged ? pull.mergeSha : generated.pending.shift() === "null" ? null : generated.fault === "identity" ? head : generated.merge,
        head: { ref: branch, sha: head, repo }, base: { ref: "main", sha: main, repo } });
      return answer([]);
    }
    return gh.run(["api", "-i", "-X", call.method, call.path, ...call.headers.flatMap(([key, value]) => ["-H", `${key}: ${value}`]),
      ...call.fields.flatMap(([key, value]) => ["-f", `${key}=${value}`])]);
  };
  const bench = new BenchTrain(assignment, {
    signal: abort.signal, scratch: kit.dir, verify: async () => true,
    record: async record => { records.push(record); return !(faults.rejectIntent && record.event === "revisionIntent"); }, reviewFile: async () => undefined,
  }, request, async (store, signal, repo, ref, sha, previous) => {
    expect([signal.aborted, repo, ref, previous]).toEqual([false, slug, branch, gh.headOf(branch) ?? null]);
    expect(records.at(-1)?.event).toBe("revisionIntent");
    writes.push("push");
    git(store, ["push", `--force-with-lease=refs/heads/${ref}:${previous ?? ""}`, origin, `${sha}:refs/heads/${ref}`]);
    if (previous) generated.pending.push("null", "stale", ...(generated.fault === "stuck" ? ["stale"] : []));
  });
  function revision(number = 1, workflow = false) {
    writeFileSync(join(clone, "change"), `revision ${number}`);
    if (workflow) {
      mkdirSync(join(clone, ".github/workflows"), { recursive: true });
      writeFileSync(join(clone, ".github/workflows/ci.yml"), "ci");
    }
    git(clone, ["add", "-A"]);
    git(clone, ["commit", "-m", "Bench revision"]);
    const bytes = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: clone, env: GIT_ENV }).stdout;
    const commit = bytes("cat-file", "commit", "HEAD");
    const seal: BenchSeal = { taskId: "T1", attempt: 1, sessionId: "session", runId: "run", generation: "generation", dispatch: `turn-${number}`,
      revision: number, previous: gh.headOf(branch) ?? null, head: git(clone, ["rev-parse", "HEAD"]), tree: git(clone, ["rev-parse", "HEAD^{tree}"]),
      metadataSha256: hash(commit.subarray(commit.indexOf("author "))), treeDigest: hash(bytes("ls-tree", "-rz", "HEAD")), checks: "not-configured" };
    const pack = Bun.spawnSync(["git", "pack-objects", "--stdout", "--revs"], { cwd: clone, env: GIT_ENV, stdin: Buffer.from("HEAD\n") }).stdout;
    return { seal, pack };
  }
  async function start() {
    await bench.admit();
    const train = new Train(host, kit.clock, kit.db, gh, { ...kit.train.options, bench });
    const reviews = withReviews(train, host);
    return { train, reviews };
  }
  return { kit, bench, start, revision, records, writes, calls, rules, tags, abort, faults, generated };
}

test("verified transfer runs real review, reconciles a stale repair preview and verifies the reviewed merge", async () => {
  const { kit, bench, start, revision, records, writes, calls, generated } = fixture();
  const { train, reviews } = await start();
  const first = revision();
  await bench.publish(first.seal, first.pack);
  expect(kit.host.spawns).toHaveLength(1);
  expect(kit.host.spawns[0]!.prompt).toContain(`git diff ${bench.assignment.base}...${first.seal.head}`);
  expect(kit.host.spawns[0]!.prompt).not.toContain("gh pr diff");
  async function verdict(taskId: string, sha: string, blocking: number) {
    const findings = blocking ? [{ severity: "blocking", path: "change", line: 1, claim: "private blocker", evidence: "failing test" }] : [];
    const resolved = blocking ? [] : [{ id: "M1", status: "fixed", why: "repaired" }];
    const data = { taskId, prHeadSha: sha, blocking, nonBlocking: 0, summary: "private review", findings, resolved };
    kit.db.conn.query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, ?, 0, ?)")
      .run(taskId, sha, blocking, JSON.stringify(data));
    await reviews.handle({ seq: 0, eventType: "review.verdict", data });
    await reviews.posted();
  }
  await verdict("T50", first.seal.head, 1);
  expect(JSON.stringify(kit.host.sends)).toContain("private blocker");
  expect(writes).toEqual(["push", "open"]);
  const repair = revision(2);
  const oldPreview = generated.merge;
  await bench.publish(repair.seal, repair.pack);
  expect(generated.pending).toEqual([]);
  expect(generated.merge).not.toBe(oldPreview);
  await train.step(slug);
  expect(kit.host.spawns).toHaveLength(2);
  await verdict("T51", repair.seal.head, 0);
  await train.step(slug);
  expect(train.records.latestFor(slug, 1)?.state).toBe("merged");
  expect(writes).toEqual(["push", "open", "push", "merge"]);
  expect(calls.filter(call => call.method === "POST" && call.path.includes("/statuses/"))).toEqual([]);
  for (const sha of [bench.assignment.base, first.seal.head, repair.seal.head, kit.gh.headOf("main")]) {
    expect(calls.some(call => call.path.endsWith(`/commits/${sha}/statuses?per_page=1`))).toBe(true);
    expect(calls.some(call => call.path.endsWith(`/commits/${sha}/check-runs?filter=all&per_page=1`))).toBe(true);
  }
  expect(JSON.stringify(calls)).not.toContain("private ");
  expect(records.at(-1)).toMatchObject({ event: "mergeVerified", head: repair.seal.head, tree: repair.seal.tree, merged: kit.gh.headOf("main") });
  train.stop();
});

test("a persistently stale preview holds the repair without repeating the push", async () => {
  const trial = fixture();
  await trial.start();
  const first = trial.revision();
  await trial.bench.publish(first.seal, first.pack);
  trial.generated.fault = "stuck";
  const repair = trial.revision(2);
  await expect(trial.bench.publish(repair.seal, repair.pack)).rejects.toThrow();
  expect(trial.generated.pending).toEqual([]);
  expect(trial.writes).toEqual(["push", "open", "push"]);
  expect(trial.records.at(-1)?.event).toBe("transferUnknown");
});

test.each(["head", "foreign", "identity", "parents", "tree"])("holds an unverified PR ref (%s) before review", async fault => {
  const trial = fixture();
  await trial.start();
  trial.generated.fault = fault;
  const { seal, pack } = trial.revision();
  await expect(trial.bench.publish(seal, pack)).rejects.toThrow();
  expect(trial.writes).toEqual(["push", "open"]);
  expect(trial.kit.host.spawns).toHaveLength(0);
  expect(trial.records.at(-1)?.event).toBe("transferUnknown");
});

test.each(["head", "treeDigest", "metadataSha256", "previous", "workflow"])("refuses mismatched %s before an external write", async field => {
  const { start, bench, revision, writes } = fixture();
  await start();
  const { seal, pack } = revision(1, field === "workflow");
  if (field !== "workflow") Object.assign(seal, { [field]: "a".repeat(40) });
  await expect(bench.publish(seal, pack)).rejects.toThrow();
  expect(writes).toEqual([]);
});

test("only the approved organization and exact pinned refs can be admitted", async () => {
  expect(() => fixture("other/bench-fixture-example-abcdef")).toThrow();
  expect(() => fixture("unlabored-bench/bench-dev-not-a-slot-abcdef")).toThrow();
  const trial = fixture();
  trial.tags.push("refs/tags/unpinned");
  await expect(trial.start()).rejects.toThrow();
  expect(trial.writes).toEqual([]);
});

test.each([403, 404])("an HTTP %i does not prove empty rules", async status => {
  const trial = fixture();
  trial.faults.rulesStatus = status;
  await expect(trial.start()).rejects.toThrow();
  expect(trial.writes).toEqual([]);
});

test.each(["planless", "truncated"] as const)("incomplete policy evidence (%s) holds admission", async fault => {
  const trial = fixture();
  trial.faults[fault] = true;
  await expect(trial.start()).rejects.toThrow();
  expect(trial.writes).toEqual([]);
});

test.each(["Dependabot", "fleetd/train"])("a successful %s check run is external, never a controller status", async name => {
  const trial = fixture();
  trial.faults.checkRun = name;
  await expect(trial.start()).rejects.toThrow();
  expect(trial.calls.at(-1)?.path).toContain("/check-runs?filter=all");
  expect(trial.writes).toEqual([]);
});

test("even a successful fleetd/train commit status holds admission or continued publication", async () => {
  const initial = fixture();
  initial.faults.statusSha = initial.bench.assignment.base;
  await expect(initial.start()).rejects.toThrow();
  expect(initial.writes).toEqual([]);
  const trial = fixture();
  await trial.start();
  const { seal, pack } = trial.revision();
  trial.faults.statusSha = seal.head;
  await expect(trial.bench.publish(seal, pack)).rejects.toThrow();
  expect(trial.writes).toEqual(["push"]);
  expect(trial.records.at(-1)?.event).toBe("transferUnknown");
});

test("a missing durable intent fences publication and subsequent retries", async () => {
  const trial = fixture();
  await trial.start();
  trial.faults.rejectIntent = true;
  const { seal, pack } = trial.revision();
  await expect(trial.bench.publish(seal, pack)).rejects.toThrow();
  trial.faults.rejectIntent = false;
  await expect(trial.bench.publish(seal, pack)).rejects.toThrow();
  expect(trial.writes).toEqual([]);
  expect(trial.records.at(-1)?.event).toBe("transferUnknown");
});

test("inherited rules and canceled trials cannot publish", async () => {
  const { start, rules, writes } = fixture();
  rules.push("inherited");
  await expect(start()).rejects.toThrow();
  expect(writes).toEqual([]);
  const trial = fixture();
  await trial.start();
  const { seal, pack } = trial.revision();
  trial.abort.abort();
  await expect(trial.bench.publish(seal, pack)).rejects.toThrow();
  expect(trial.writes).toEqual([]);
});

test("an attempted GitHub post or foreign read cannot pass through the offline train", async () => {
  const { start, calls, kit, bench } = fixture();
  const { train } = await start();
  const before = calls.length;
  const hub = new Hub({ home: kit.dir, listen: { host: "127.0.0.1", port: 0 } }, kit.db, kit.clock);
  hub.area("offline_bench_train", () => bench);
  const broker = new LeadCalls(hub);
  broker.register("github_token_renew", () => { throw new Error("must not dispatch"); });
  const response = await broker.answer("devbox", { id: "call", threadId: "writer", cwd: kit.clone, call: { op: "github_token_renew" } });
  expect(response).toMatchObject({ error: { code: "forbidden" } });
  expect(await renewNow(hub, WS, "devbox")).toMatchObject({ renewed: "no" });
  await expect(train.github.get(`repos/${REPO}`)).rejects.toThrow();
  await expect(train.github.commentOnce(slug, 1, "agent text")).rejects.toThrow();
  await expect(train.github.postTrainStatus(slug, "f".repeat(40), "agent text")).rejects.toThrow();
  expect(calls).toHaveLength(before);
});

test("ordinary train keeps GitHub posts and normal branch updates", async () => {
  const kit = new Kit();
  kits.push(kit);
  kit.pr(1, "fleetd/T1-test", { change: "normal" });
  kit.commitMain({ other: "advance" });
  await kit.enqueue(1);
  await kit.settle();
  expect(kit.change(1).state).toBe("merged");
  expect(kit.gh.statuses[0]?.[1]).toBe("fleetd/train");
  expect(kit.gh.calls.some(args => args[1] === "update-branch")).toBe(true);
});
