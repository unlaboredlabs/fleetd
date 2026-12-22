import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateHash, privatePolicy, provisionPrivateGit, type PrivateGit, type PrivateGitOptions, type PrivateServiceEvent,
  type PrivateWrite } from "../../src/bench_git/index.ts";
import { Repository } from "../../src/bench_git/repository.ts";
import { GIT_ENV } from "../train_kit.ts";
import { privateCertificate } from "./fixture.ts";

const services = new Set<PrivateGit>();
const branch = "fleetd/T1-bench";
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const certificate = privateCertificate();
afterEach(async () => {
  for (const service of services) await service.stop();
  services.clear();
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "git-service-"));
  const directory = join(cwd, "destination");
  const events: PrivateServiceEvent[] = [];
  function git(args: string[], input?: string | Uint8Array, store = cwd) {
    const result = Bun.spawnSync(["git", ...args], { cwd: store, env: GIT_ENV,
      stdin: typeof input === "string" ? Buffer.from(input) : input ?? "ignore" });
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout;
  }
  function commit(value: string, parent?: string, file = "data") {
    let tree = git(["hash-object", "-w", "--stdin"], value).toString().trim();
    let entry = file === "gitlink" ? `160000 commit ${parent}` : `100644 blob ${tree}`;
    for (const part of file.split("/").reverse()) {
      tree = git(["mktree"], `${entry}\t${part}\n`).toString().trim();
      entry = `040000 tree ${tree}`;
    }
    const head = git(["commit-tree", tree, ...parent ? ["-p", parent] : [], "-m", value]).toString().trim();
    const raw = git(["cat-file", "commit", head]);
    const revision = { head, tree, treeDigest: hash(git(["ls-tree", "-rz", head])), metadataSha256: hash(raw.subarray(raw.indexOf("author "))) };
    return { revision, pack: git(["pack-objects", "--stdout", "--revs"], head + "\n") };
  }
  git(["init", "--bare", "--template=", "--object-format=sha1"]);
  const root = commit("root");
  const controlsSha256 = "a".repeat(64);
  const options: PrivateGitOptions = {
    cert: certificate.cert, key: certificate.key, directory, controlsSha256, rootPack: root.pack,
    identity: {
      profile: "offline-native-private-git-v1", trialId: "trial", order: "W1", deadlineMs: Date.now() + 60_000,
      project: { machineId: "devbox", projectId: "example" }, binding: { workspaceId: "offline", botId: '["devbox","example"]',
        allocationId: "allocation", attemptRef: "attempt", jobId: "job", manifestSha256: "b".repeat(64) },
      slug: "private/example", repositoryId: 31, endpoint: "https://git.bench.invalid", serviceSha256: certificate.serviceSha256,
      policySha256: privateHash(privatePolicy(controlsSha256)), branch, base: root.revision.head, baseTree: root.revision.tree,
      snapshotTags: ["refs/tags/snapshot"],
    },
    witness: async event => { events.push(event); return true; },
  };
  const push = (submission = 1, parent = options.identity.base, old: string | null = null) =>
    ({ op: "push" as const, submission, branch, old, ...commit(`change ${submission}:${old}`, parent) });
  const open = (head: string, submission = 1) => ({ op: "open" as const, submission, branch, head });
  const merge = (revision: { head: string; tree: string }, base = options.identity.base, submission = 1) =>
    ({ op: "merge" as const, submission, number: submission, head: revision.head, tree: revision.tree, base, method: "squash" as const });
  async function start() {
    const service = await provisionPrivateGit(options);
    services.add(service);
    return service;
  }
  return { start, options, git, directory, events, commit, push, open, merge };
}

test("leased publication, same-PR repair and four serial gated squash landings with independent pack readback", async () => {
  const { start, options, git, events, push, open, merge } = fixture();
  const service = await start();
  const { publisher, observer } = service;
  expect("write" in observer).toBe(false);
  let base = options.identity.base;
  let old: string | null = null;
  for (const submission of [1, 2, 3, 4]) {
    const change = push(submission, base, old);
    expect((await publisher.write(change)).pr).toBeNull();
    let revision = change.revision;
    const opened = await publisher.write(open(revision.head, submission));
    expect(opened.pr).toMatchObject({ number: submission, state: "open", head: revision.head, base });
    if (submission === 1) {
      const repair = push(1, revision.head, revision.head);
      revision = repair.revision;
      const updated = await publisher.write(repair);
      expect(updated.pr).toMatchObject({ number: 1, state: "open", head: revision.head, createdAtMs: opened.pr!.createdAtMs });
    }
    const landed = await publisher.write(merge(revision, base, submission));
    const readback = await observer.snapshot();
    expect(readback).toEqual(landed);
    expect(readback.events).toEqual(events);
    expect(readback.prs.length).toBe(submission);
    const merged = readback.pr!.merged!;
    expect(readback.refs["refs/heads/main"]).toBe(merged);
    for (const pr of readback.prs) expect(readback.refs[`refs/pull/${pr.number}/head`]).toBe(pr.head);
    const pack = await observer.fetch(readback.refs);
    git(["index-pack", "--strict", "--stdin"], pack);
    expect(git(["cat-file", "commit", merged]).toString()).toBe(`tree ${revision.tree}\nparent ${base}\n` +
      "author Offline Bench <bench@example.invalid> 946684800 +0000\ncommitter Offline Bench <bench@example.invalid> 946684800 +0000\n" +
      "\nOffline Bench submission\n\nVerified offline trial revision.\n");
    const result = events.at(-1)!;
    if (result.event !== "result") throw new Error("missing merge result");
    expect(result.data.casAtMs!).toBeLessThanOrEqual(result.data.ledgerAtMs!);
    expect(result.data.ledgerAtMs!).toBeLessThanOrEqual(result.atMs);
    base = merged;
    old = revision.head;
  }
  await expect(publisher.write(push(5, base, old))).rejects.toThrow();
  expect((await observer.snapshot()).prs.length).toBe(4);
  expect(events.at(-1)?.submission).toBe(4);
});

test("the retained observer reconciles a fenced destination through witnessed retirement", async () => {
  const { start, options, events, directory } = fixture();
  const service = await start();
  const { publisher, observer } = service;
  service.fence();
  const snapshot = await observer.snapshot();
  expect(snapshot).toEqual(await publisher.snapshot());
  expect(snapshot.policy).toEqual(privatePolicy(options.controlsSha256));
  expect((await observer.fetch(snapshot.refs)).byteLength).toBeGreaterThan(0);
  expect(readFileSync(join(directory, "ledger.jsonl"), "utf8")).toContain(options.identity.trialId);
  await service.destroy(async bytes => {
    expect(Buffer.from(bytes)).toEqual(readFileSync(join(directory, "ledger.jsonl")));
    expect(JSON.parse(Buffer.from(bytes).toString().trimEnd().split("\n").at(-1)!)).toMatchObject({ event: "intent", data: { op: "destroy" } });
    return hash(bytes);
  });
  services.delete(service);
  expect(existsSync(options.directory)).toBe(false);
  await expect(observer.snapshot()).rejects.toThrow();
  for (const [index, event] of events.entries()) {
    expect(event.seq).toBe(index + 1);
    expect(event.previous).toBe(index ? privateHash(events[index - 1]) : null);
  }
});

test("a lost destroy-intent receipt leaves the ledger in place without a destruction result", async () => {
  const { start, directory, events } = fixture();
  const service = await start();
  await expect(service.destroy(async () => "")).rejects.toThrow();
  expect(events.at(-1)).toMatchObject({ event: "intent", data: { op: "destroy" } });
  expect(existsSync(join(directory, "ledger.jsonl"))).toBeTrue();
});

test.each(["identity", "policy", "SPKI", "private key", "expired", "bootstrap ack", "branch", "snapshot tag"])(
  "rejects %s before repository creation", async fault => {
    const { start, options, directory } = fixture();
    const approved = privateHash(options.identity);
    options.witness = async event => fault !== "bootstrap ack" && (fault !== "identity" || event.identitySha256 === approved);
    if (fault === "identity") options.identity.repositoryId++;
    if (fault === "policy") options.controlsSha256 = "f".repeat(64);
    if (fault === "SPKI") options.identity.serviceSha256 = "f".repeat(64);
    if (fault === "private key") options.key = privateCertificate().key;
    if (fault === "expired") options.identity.deadlineMs = Date.now();
    if (fault === "branch") options.identity.branch = "main";
    if (fault === "snapshot tag") options.identity.snapshotTags = ["refs/heads/extra"];
    await expect(start()).rejects.toThrow();
    expect(existsSync(directory)).toBe(false);
  });

test.each([".fleetd/pre-push.json", "gitlink"])("protected tree entry %s", async file => {
  const { start, options, commit } = fixture();
  const { publisher, observer } = await start();
  const original = await observer.snapshot();
  const change = commit("change", options.identity.base, file);
  await expect(publisher.write({ op: "push", branch, old: null, submission: 1, ...change })).rejects.toThrow();
  expect((await observer.snapshot()).refs).toEqual(original.refs);
});

test("a workflow file is published like any other, but the starting tree has none", async () => {
  const { start, options, commit, open, merge } = fixture();
  const { publisher } = await start();
  const change = commit("change", options.identity.base, ".github/workflows/action.yml");
  await publisher.write({ op: "push", branch, old: null, submission: 1, ...change });
  await publisher.write(open(change.revision.head));
  expect((await publisher.write(merge(change.revision))).pr?.merged).toBeString();
  const other = fixture();
  const root = other.commit("root", undefined, ".github/workflows/action.yml");
  Object.assign(other.options.identity, { base: root.revision.head, baseTree: root.revision.tree });
  await expect(provisionPrivateGit({ ...other.options, rootPack: root.pack })).rejects.toThrow();
});

test("packs require exactly the current ref table", async () => {
  const { start, push } = fixture();
  const { publisher, observer } = await start();
  const original = await observer.snapshot();
  await publisher.write(push());
  await expect(observer.fetch(original.refs)).rejects.toThrow();
  expect((await observer.snapshot()).refusals[0]?.actor).toBe("observer");
});

test.each(["publisher", "observer"] as const)("losing the %s pack body fences publication", async role => {
  const { start, options, push } = fixture();
  let held = false;
  options.onRefusal = () => { held = true; };
  const service = await start();
  const { refs } = await service.observer.snapshot();
  const bytes = Response.prototype.bytes;
  const receive = spyOn(Response.prototype, "bytes").mockImplementation(async function (this: Response) {
    if (this.url.startsWith("https:")) throw new Error("lost pack body");
    return bytes.call(this);
  });
  try {
    await expect(service[role].fetch(refs)).rejects.toThrow("lost pack body");
  } finally { receive.mockRestore(); }
  expect(held).toBe(true);
  await expect(service.publisher.write(push())).rejects.toThrow();
  expect((await service.observer.snapshot()).refs).toEqual(refs);
});

test.each(["push intent", "merge result"])("retirement during a pending %s retains the ledger", async phase => {
  const { start, options, events, push, open, merge, directory } = fixture();
  const pending = Promise.withResolvers<void>();
  const ack = Promise.withResolvers<boolean>();
  let held = false;
  options.onRefusal = () => { held = true; };
  options.witness = async event => {
    events.push(event);
    if (phase === "push intent" ? event.event === "intent" && event.data.op === "push" : event.event === "result" && event.data.pr?.merged) {
      pending.resolve();
      return ack.promise;
    }
    return true;
  };
  const service = await start();
  const change = push();
  if (phase === "merge result") {
    await service.publisher.write(change);
    await service.publisher.write(open(change.revision.head));
  }
  const writing = service.publisher.write(phase === "push intent" ? change : merge(change.revision)).then(() => true, () => false);
  await pending.promise;
  if (phase === "push intent") service.fence();
  const closing = service.destroy(async bytes => hash(bytes)).then(() => true, () => false);
  ack.resolve(phase === "push intent");
  expect(await writing).toBe(false);
  expect(await closing).toBe(false);
  expect(held).toBe(true);
  expect(events.some(row => row.event === "intent" && row.data.op === "destroy")).toBe(false);
  expect(readFileSync(join(directory, "ledger.jsonl"), "utf8")).toContain("refusedAtMs");
});

test.each(["intent", "result"])("fencing releases the lock despite a stalled %s acknowledgement", async phase => {
  const { start, options, push } = fixture();
  const pending = Promise.withResolvers<void>();
  const ack = Promise.withResolvers<boolean>();
  options.witness = async event => {
    if (event.seq > 2 && event.event === phase) {
      pending.resolve();
      return ack.promise;
    }
    return true;
  };
  const service = await start();
  const change = push();
  const writing = service.publisher.write(change).then(() => true, () => false);
  await pending.promise;
  service.fence();
  expect(await writing).toBe(false);
  const snapshot = await service.observer.snapshot();
  expect(snapshot.refusals.length).toBe(1);
  expect(snapshot.refs[`refs/heads/${branch}`]).toBe(phase === "intent" ? undefined : change.revision.head);
  ack.resolve(true);
  expect(await service.observer.snapshot()).toEqual(snapshot);
  await service.stop();
});

test("the original deadline interrupts a missing witness response without an explicit fence", async () => {
  const { start, options, push } = fixture();
  options.witness = async event => event.seq > 2 ? new Promise<boolean>(() => {}) : true;
  const { publisher, observer } = await start();
  const { refs } = await observer.snapshot();
  const now = spyOn(Date, "now").mockReturnValue(options.identity.deadlineMs - 20);
  try {
    await expect(publisher.write(push())).rejects.toThrow();
    expect((await observer.snapshot()).refs).toEqual(refs);
  } finally { now.mockRestore(); }
});

test("deadline is checked again after the witness ack; only observation survives", async () => {
  const { start, options, push } = fixture();
  const now = spyOn(Date, "now");
  try {
    options.witness = async event => {
      if (event.event === "intent" && event.data.op === "push") now.mockReturnValue(options.identity.deadlineMs);
      return true;
    };
    const { publisher, observer } = await start();
    const original = await observer.snapshot();
    await expect(publisher.write(push())).rejects.toThrow();
    expect((await observer.snapshot()).refs).toEqual(original.refs);
  } finally { now.mockRestore(); }
});

test.each(["foreign branch", "extra field", "unknown op", "stale lease", "unacknowledged", "cancel on ack", "bad pack", "metadata", "digest"])(
  "no push or retry after %s", async fault => {
    const { start, push, options } = fixture();
    let held = false;
    options.onRefusal = () => { held = true; };
    options.witness = async event => {
      if (event.event !== "intent" || event.data.op !== "push") return true;
      if (fault === "cancel on ack") service.fence();
      return fault !== "unacknowledged";
    };
    const service = await start();
    const { publisher, observer } = service;
    const original = await observer.snapshot();
    const operation = push();
    if (fault === "foreign branch") operation.branch = "main";
    if (fault === "extra field") Object.assign(operation, { repositoryId: 99 });
    if (fault === "unknown op") {
      Reflect.deleteProperty(operation, "pack");
      Object.assign(operation, { op: "delete" });
    }
    if (fault === "stale lease") operation.old = options.identity.base;
    if (fault === "bad pack") operation.pack[0] = 0;
    if (fault === "metadata") operation.revision.metadataSha256 = "a".repeat(64);
    if (fault === "digest") operation.revision.treeDigest = "b".repeat(64);
    await expect(publisher.write(operation)).rejects.toThrow();
    expect(held).toBe(true);
    const observed = await observer.snapshot();
    expect(observed.refs).toEqual(original.refs);
    expect(observed.refusals.length).toBe(1);
    await expect(publisher.write(push())).rejects.toThrow();
    await expect(service.destroy(async bytes => hash(bytes))).rejects.toThrow();
  });

test.each(["extra ref", "lost ledger", "truncated ledger", "Git config", "hooks", "alternate"])("holds on %s", async fault => {
  const { start, directory, git, options, push } = fixture();
  const { publisher, observer } = await start();
  const repo = join(directory, "repo.git");
  const ledger = join(directory, "ledger.jsonl");
  if (fault === "extra ref") git(["update-ref", "refs/pull/1/merge", options.identity.base], undefined, repo);
  if (fault === "lost ledger") rmSync(ledger);
  if (fault === "truncated ledger") writeFileSync(ledger, "");
  if (fault === "Git config") git(["config", "remote.other.url", "file:///dev/null"], undefined, repo);
  if (fault === "hooks") writeFileSync(join(repo, "hooks"), "unexpected");
  if (fault === "alternate") writeFileSync(join(repo, "objects/info/alternates"), "unexpected");
  await expect(publisher.write(push())).rejects.toThrow();
  await expect(observer.snapshot()).rejects.toThrow();
});

test.each(["second PR", "wrong PR", "foreign repo", "stale repair", "wrong head", "wrong main", "wrong tree", "wrong method",
  "next while open", "no merge authorization"])("refuses %s without moving main or closing the PR", async fault => {
  const { start, options, push, open, merge } = fixture();
  options.witness = async event => !(fault === "no merge authorization" && event.event === "intent" && event.data.op === "merge");
  const { publisher, observer } = await start();
  const change = push();
  const { head } = change.revision;
  await publisher.write(change);
  const opened = await publisher.write(open(head));
  const request = merge(change.revision);
  if (fault === "wrong PR") request.number++;
  if (fault === "foreign repo") Object.assign(request, { slug: "private/foreign" });
  if (fault === "wrong head") request.head = options.identity.base;
  if (fault === "wrong main") request.base = head;
  if (fault === "wrong tree") request.tree = options.identity.baseTree;
  if (fault === "wrong method") Object.assign(request, { method: "merge" });
  let operation: PrivateWrite = request;
  if (fault === "second PR") operation = open(head);
  if (fault === "stale repair") operation = push(1, head, null);
  if (fault === "next while open") operation = push(2, head, head);
  await expect(publisher.write(operation)).rejects.toThrow();
  const current = await observer.snapshot();
  expect(current.refs).toEqual(opened.refs);
  expect(current.pr).toEqual(opened.pr);
});

test.each(["old main", "missing lease"])("new submission refuses %s", async fault => {
  const { start, git, push, open, merge, options } = fixture();
  const { publisher, observer } = await start();
  const change = push();
  const { head } = change.revision;
  await publisher.write(change);
  await publisher.write(open(head));
  const landed = await publisher.write(merge(change.revision));
  git(["index-pack", "--strict", "--stdin"], await observer.fetch(landed.refs));
  const operation = fault === "old main" ? push(2, options.identity.base, head) : push(2, landed.pr!.merged!, null);
  await expect(publisher.write(operation)).rejects.toThrow();
  expect((await observer.snapshot()).refs).toEqual(landed.refs);
});

test.each(["split after CAS", "lost result acknowledgement", "lost HTTPS reply"])("%s preserves evidence and fences instead of replaying", async fault => {
  const { start, push, open, merge, options } = fixture();
  options.witness = async event => {
    if (fault === "lost result acknowledgement" && event.event === "result" && event.data.pr?.merged) throw new Error("lost reply");
    return true;
  };
  const { publisher, observer } = await start();
  const change = push();
  await publisher.write(change);
  await publisher.write(open(change.revision.head));
  const request = merge(change.revision);
  const split = fault === "split after CAS";
  const verify = spyOn(Repository.prototype, "verifyLanding");
  const receive = spyOn(Response.prototype, "json");
  try {
    if (split) verify.mockRejectedValueOnce(new Error("unavailable after ref transaction"));
    if (fault === "lost HTTPS reply") receive.mockRejectedValueOnce(new Error("connection closed"));
    await expect(publisher.write(request)).rejects.toThrow();
    await expect(publisher.write(request)).rejects.toThrow();
    const observed = await observer.snapshot();
    expect(observed.refs["refs/heads/main"]).not.toBe(options.identity.base);
    expect(observed.events.at(-1)?.event).toBe(split ? "intent" : "result");
    expect(observed.pr?.state).toBe(split ? "open" : "closed");
    expect((await observer.fetch(observed.refs)).byteLength).toBeGreaterThan(0);
    expect(verify).toHaveBeenCalledTimes(1);
  } finally {
    verify.mockRestore();
    receive.mockRestore();
  }
});
