import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { mkdirSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { handle } from "../../src/cli/agent_mcp/index.ts";
import { jobRequest } from "../../src/cli/job.ts";
import { decodeLeadCall, decodeOutput } from "../../src/hub/api/decode.ts";
import { serve, stop } from "../../src/hub/http/index.ts";
import { jobs, type JobPort } from "../../src/hub/jobs/index.ts";
import { registerLeadCalls } from "../../src/hub/jobs/tools.ts";
import { leadCalls, type LeadCall } from "../../src/hub/lead_calls/index.ts";
import { check } from "../../src/hub/lead_calls/policy.ts";
import { decodeInput } from "../../src/pkg/tools.ts";
import type { BenchCheckpoint, BenchManifest, BenchReceipt, JobOutput, JobRunInput } from "../../src/shared/contracts.ts";
import { decodeJobAck, MAX_INPUT_BYTES, sha256, validateJob } from "../../src/shared/jobs.ts";
import { nameOrder } from "../../src/hub/vault/items.ts";
import { OTHER, PROJECT, type VaultHub, vaultHub } from "../vault-kit.ts";
import { workstream } from "../work-kit.ts";

const setup = "echo preparing\n";
const spec = { size: "8/16", setup, setupSha256: sha256(setup), command: "echo done" };
const input = { projectRef: PROJECT, ...spec };
const privateBytes = Buffer.from("one-job-test-canary\0\n");
const setupBytes = Buffer.from("setup-only-canary\n");
let kit: VaultHub;
let released: string[];
let received: (string | undefined)[];
let setupReceived: (string | undefined)[];
let runtimes: (string | undefined)[];
let port: JobPort;

beforeEach(() => {
  kit = vaultHub();
  released = [];
  received = [];
  setupReceived = [];
  runtimes = [];
  port = {
    async launch(_project, id, launch, secret, setupSecret) {
      expect(launch).not.toHaveProperty("sealedSecret");
      expect(launch).not.toHaveProperty("sealedSetupSecret");
      expect(launch).not.toHaveProperty("setupSecretName");
      runtimes.push(launch.runtime);
      received.push(secret && sha256(secret));
      setupReceived.push(setupSecret && sha256(setupSecret));
      jobs(kit.hub).started(id);
    },
    async release(_project, id) {
      released.push(id);
      return 0.125;
    },
  };
});

afterEach(() => kit.done());

const bench: BenchManifest = {
  trialId: "trial", mode: "lifecycle", size: spec.size, timeoutSec: 7200,
  setupSha256: spec.setupSha256, commandSha256: sha256(spec.command), inputs: [], projects: [],
};

test("the shared job decoder preserves approved manifest bytes and refuses unsupported opt-ins", () => {
  const native: BenchManifest = {
    ...bench, mode: "native", projects: [{ repoId: "repo", projectId: "project" }],
    inputs: [{ sha256: sha256("archive"), name: "archive" }], gateSha256: sha256("gate"),
    verifierSha256: sha256("verify"), policySha256: sha256("policy"), nodeSha256: sha256("node"),
  };
  const integrity = { imageSha256: sha256("archive"), entrypointSha256: sha256("plan"), networkSha256: sha256("offline"), relayId: null };
  const relay = { origin: "https://relay.invalid", tlsSpkiSha256: [sha256("tls")], publicKey: Buffer.alloc(32).toString("base64") };
  const online = { ...integrity, relayId: "online", relay };
  for (const manifest of [bench, native, { ...bench, runtime: "podman", integrity }, { ...bench, integrity: online },
    { ...native, integrity: online }, { ...native, integrity: { entrypointSha256: sha256("tool"), networkSha256: sha256("net"), relayId: null } }]) {
    const request = { ...input, attemptRef: "attempt", bench: manifest };
    const decoded = decodeInput("job_run", request) as JobRunInput;
    expect(JSON.stringify(decoded.bench)).toBe(JSON.stringify(manifest));
    expect(decoded.bench).not.toBe(manifest);
  }
  expect(() => decodeInput("job_run", { ...input, bench })).toThrow("attemptRef");
  for (const field of ["connected", "grader", "approval", "grant", "binding", "manifest", "authorization", "keyId", "modules", "secretBase64", "setupSecretBase64"]) {
    expect(() => decodeInput("job_run", { ...input, [field]: {} })).toThrow("unknown field");
  }
  for (const invalid of [null, { ...bench, integrity: {} }, { ...bench, runtime: null }, { ...bench, setupSha256: "wrong" },
    { ...bench, integrity: { ...integrity, extra: true } }, { ...bench, integrity: { ...integrity, relayId: "online" } },
    { ...bench, integrity: { ...integrity, imageSha256: "wrong" } },
    { ...bench, integrity: { ...integrity, relay } }, { ...bench, integrity: { ...online, relay: { ...relay, authorization: "private" } } },
    { ...native, projects: [{ ...native.projects[0], unexpected: true }] }]) {
    expect(() => decodeInput("job_run", { ...input, attemptRef: "attempt", bench: invalid })).toThrow();
  }
  expect(decodeInput("job_run", input)).toEqual({ ...input, timeoutSec: 7200 });
});

test("both lookup variants accept only bounded Bench cursors and preserve receipt lines", async () => {
  const { call, hub, memberDevice } = kit;
  jobs(hub).install(port);
  const { job } = await call<JobOutput>(memberDevice, "job_run", input);
  expect(job).not.toHaveProperty("bench");
  for (const target of [{ jobId: job.jobId }, { attemptRef: job.attemptRef! }]) {
    const lookup = { projectRef: PROJECT, ...target };
    expect(decodeInput("job_show", lookup)).toEqual(lookup);
    expect(await call(memberDevice, "job_show", lookup)).toEqual({ job });
    for (const benchAfter of [0, 4096]) {
      const request = { ...lookup, benchAfter };
      expect(decodeInput("job_show", request)).toEqual(request);
      await expect(call(memberDevice, "job_show", request)).rejects.toThrow("hosted workspace");
    }
    for (const benchAfter of [null, -1, 0.5, 4097, "1"]) expect(() => decodeInput("job_show", { ...lookup, benchAfter })).toThrow();
  }
  const checkpoint: BenchCheckpoint = { mode: "lifecycle", coverage: "unknown", count: 0, seq: 0, sealed: false, digest: null };
  const receipt: BenchReceipt = {
    ...checkpoint, status: "unknown", cause: null,
    binding: { workspaceId: "workspace", botId: "devbox", jobId: job.jobId, attemptRef: job.attemptRef!, allocationId: null,
      manifestSha256: sha256(JSON.stringify(bench)) },
  };
  const line = '{"event":"setup"}\n';
  const binding = { ...receipt.binding, allocationId: "computer" };
  const nonce = "00112233445566778899aabbccddeeff";
  const graderGate: BenchReceipt["graderGate"] = {
    phase: "confirmed", runnerVersion: 8, binding, descriptorSha256: sha256("descriptor"), grantId: "example",
    seq: 14, digest: sha256("closure"), populated: 0, nonce,
  };
  const graderTiming: BenchCheckpoint["graderTiming"] = {
    binding, closureSha256: graderGate.digest, chargeableNs: 14000000000,
    stages: [
      { stage: "hidden", prep: { startNs: 1000000000, durationNs: 2000000000 }, execution: { startNs: 8000000000, durationNs: 3000000000 } },
      { stage: "full", prep: { startNs: 12000000000, durationNs: 4000000000 }, execution: { startNs: 20000000000, durationNs: 5000000000 } },
    ],
  };
  for (const evidence of [receipt, { ...receipt, binding, seq: 1, count: 1, digest: sha256(line), lines: [line] },
    { ...receipt, binding, graderGate, graderLive: { nonce, checkedAtMs: 2000000000000 } },
    { ...receipt, binding, graderGate, graderTiming }]) {
    const output = { job: { ...job, bench: evidence } };
    expect(decodeOutput("job_show", output)).toEqual(output);
  }
});

test("self-hosted tools and node calls never downgrade Bench requests to ordinary jobs", async () => {
  const { call, hub, memberDevice } = kit;
  const request = { ...input, attemptRef: "attempt", bench };
  await expect(call(memberDevice, "job_run", request)).rejects.toThrow("hosted workspace");
  jobs(hub).install(port);
  await expect(call(memberDevice, "job_run", request)).rejects.toThrow("hosted workspace");
  await expect(jobs(hub).run(PROJECT, request)).rejects.toThrow("hosted admission");
  expect(() => decodeLeadCall({ op: "job_run", ...spec, bench })).toThrow("hosted workspace");
  expect(() => decodeLeadCall({ op: "job_show", jobId: "job", benchAfter: 0 })).toThrow("hosted workspace");
  expect(received).toEqual([]);
  expect(jobs(hub).list(PROJECT)).toEqual([]);
});

test("no computer provider, wrong grants, script or input hashes, or invalid limits never launch", async () => {
  const { call, hub, memberDevice, agent } = kit;
  await expect(call(memberDevice, "job_run", input)).rejects.toThrow("fleetd's computers");
  jobs(hub).install(port);
  await expect(call(agent([{ role: "operate", machines: ["elsewhere"] }]), "job_run", input)).rejects.toThrow("operate");
  await expect(call(memberDevice, "job_run", { ...input, setup: "changed" })).rejects.toThrow("SHA-256");
  const file = { name: "data", data: "eA==", sha256: sha256("y") };
  await expect(call(memberDevice, "job_run", { ...input, files: [file] })).rejects.toThrow("SHA-256");
  expect(() => validateJob({ ...input, files: [{ ...file, name: "../data" }] })).toThrow("filename");
  expect(() => validateJob({ ...input, secretName: "ONE", sealedSecret: "another" })).toThrow("not both");
  expect(() => validateJob({ ...input, setupSecretName: "ONE", sealedSetupSecret: "another" })).toThrow("not both");
  expect(() => validateJob({ ...input, setupSecretName: "bad name" })).toThrow("variable name");
  expect(() => validateJob({ ...input, runtime: "other" })).toThrow("podman");
  expect(() => validateJob({ ...input, sealedSetupSecret: "" })).toThrow("nonempty");
  expect(() => validateJob({ ...input, sealedSetupSecret: Buffer.alloc(2 << 20).toString("base64") })).toThrow("oversized");
  await expect(call(memberDevice, "job_run", { ...input, sealedSetupSecret: Buffer.alloc(64).toString("base64") })).rejects.toThrow("sealed");
  expect(() => validateJob({ ...input, timeoutSec: 86401 })).toThrow("86400");
  expect(() => validateJob({ ...input, deadlineMs: Date.now() })).toThrow("deadlineMs");
  for (const attemptRef of ["", "a/b", "a".repeat(129), 5, null]) expect(() => validateJob({ ...input, attemptRef })).toThrow("attemptRef");
  expect(validateJob({ ...input, timeoutSec: 86400 }).timeoutSec).toBe(86400);
  expect(received).toEqual([]);
  expect(jobs(hub).list(PROJECT)).toEqual([]);
});

test("a lost admission response is recoverable by reference only in its bot, without a second launch", async () => {
  const { call, hub, memberDevice } = kit;
  const service = jobs(hub);
  service.install(port);
  const attemptRef = "lost_response-1";
  const request = { ...input, attemptRef };
  const target = { projectRef: PROJECT, attemptRef };
  await call(memberDevice, "job_run", request);
  const { job } = await call<JobOutput>(memberDevice, "job_show", target);
  expect(job.attemptRef).toBe(attemptRef);
  expect(await call(memberDevice, "job_run", request)).toEqual({ job });
  expect(received).toHaveLength(1);
  await expect(call(memberDevice, "job_show", { ...target, projectRef: OTHER })).rejects.toThrow("No such job");
  await expect(call(memberDevice, "job_show", { ...target, jobId: job.jobId })).rejects.toThrow("invalid");
  await expect(call(memberDevice, "job_show", { projectRef: PROJECT })).rejects.toThrow("invalid");
  expect((await service.run(OTHER, request)).jobId).not.toBe(job.jobId);
  await service.cancel(PROJECT, job.jobId);
  expect(await call(memberDevice, "job_show", target)).toMatchObject({ job: { state: "cancelled", ack: { stopCause: "cancel" } } });
  expect((await service.run(PROJECT, request)).state).toBe("cancelled");
  expect(received).toHaveLength(2);
});

test("silent loss preserves only trusted progress; neither admission nor a late result can supply an exit", async () => {
  const service = jobs(kit.hub);
  service.install(port);
  const now = new Date(kit.clock.now()).toISOString();
  const forged = { commandStartedAt: now, commandExitedAt: now, commandExitCode: 0, processesGone: true, finalAt: now };
  const job = await service.run(PROJECT, { ...spec, ack: forged });
  expect(job.attemptRef).toBeString();
  expect(job.ack).toBeUndefined();
  const progress = { setupSha256: spec.setupSha256, setupOutcome: "succeeded", commandStartedAt: now, lastContactAt: now } as const;
  service.acknowledge(job.jobId, progress);
  expect(service.show(PROJECT, job.jobId).ack).toEqual(progress);
  await service.finish(job.jobId, { state: "failed", exitCode: null, outputTail: "" });
  service.acknowledge(job.jobId, forged);
  await service.finish(job.jobId, { state: "succeeded", exitCode: 0, outputTail: "", ack: forged });
  expect(service.show(PROJECT, job.jobId).ack).toEqual({ ...progress, stopCause: "lost" });
  expect(released).toEqual([job.jobId]);
  expect(decodeJobAck({ ...forged, commandExitedAt: "yesterday" })).toBeUndefined();
  expect(decodeJobAck({ ...forged, processesGone: "true" })).toBeUndefined();
  expect(decodeJobAck({ ...forged, private: "dropped" })).toEqual(forged);
});

test("API records exit, bounded tail, times and final cost; immutable terminal state scoped to this bot", async () => {
  const { call, hub, memberDevice, clock } = kit;
  const service = jobs(hub);
  service.install(port);
  const { job } = await call<JobOutput>(memberDevice, "job_run", input);
  expect(job).toMatchObject({ state: "running", startedAt: new Date(clock.now()).toISOString(), stoppedAt: null, size: "8/16" });
  const target = { jobId: job.jobId, projectRef: PROJECT };
  for (const op of ["job_show", "job_cancel"]) await expect(call(memberDevice, op, { ...target, projectRef: OTHER })).rejects.toThrow("No such job");
  clock.advance(1400);
  const ack = { commandStartedAt: job.startedAt!, commandExitedAt: new Date(clock.now()).toISOString(), commandExitCode: 23, processesGone: true };
  await service.finish(job.jobId, { state: "failed", exitCode: 23, outputTail: "a".repeat(20000) + "end", ack });
  expect(released).toEqual([job.jobId]);
  const done = await call<JobOutput>(memberDevice, "job_show", target);
  expect(done.job).toMatchObject({ state: "failed", exitCode: 23, stoppedAt: new Date(clock.now()).toISOString(), costUsd: 0.125 });
  expect(done.job.outputTail).toHaveLength(16384);
  expect(done.job.ack).toEqual({ ...ack, stopCause: "exit" });
  expect(done.job.outputTail).toEndWith("end");
  expect(await call(memberDevice, "job_cancel", target)).toEqual(done);
  expect(await call(memberDevice, "job_list", { projectRef: PROJECT })).toEqual({ jobs: [done.job] });
  expect(await call(memberDevice, "job_list", { projectRef: OTHER })).toEqual({ jobs: [] });
  expect(released).toEqual([job.jobId]);
});

test("timeout includes startup, release retries and a late success cannot replace cancellation", async () => {
  const { hub, clock } = kit;
  const service = jobs(hub);
  let attempts = 0;
  service.install({ ...port, launch: async () => {}, release: async (...args) => {
    if (++attempts === 1) throw new Error("offline");
    return port.release(...args);
  } });
  const first = await service.run(PROJECT, { ...spec, timeoutSec: 10 });
  clock.advance(10000);
  await service.sweep();
  expect(attempts).toBe(1);
  expect(service.show(PROJECT, first.jobId).state).toBe("timed_out");
  expect(service.show(PROJECT, first.jobId).ack).toEqual({ stopCause: "timeout" });
  await service.sweep();
  const next = await service.run(PROJECT, spec);
  await service.cancel(PROJECT, next.jobId);
  await service.finish(next.jobId, { state: "succeeded", exitCode: 0, outputTail: "late" });
  expect(service.show(PROJECT, next.jobId).state).toBe("cancelled");
  expect(service.show(PROJECT, next.jobId).ack).toEqual({ stopCause: "cancel" });
  expect(released).toEqual([first.jobId, next.jobId]);
});

test("a hub timeout releases immediately and accepts delayed guest output and closure independently", async () => {
  const { hub, clock } = kit;
  const service = jobs(hub);
  service.install({ ...port, launch: async (_project, id) => {
    clock.advance(2000);
    service.started(id);
  } });
  const { jobId, attemptRef } = await service.run(PROJECT, { ...spec, timeoutSec: 10 });
  const commandStartedAt = new Date(clock.now()).toISOString();
  service.acknowledge(jobId, { commandStartedAt, lastContactAt: commandStartedAt });
  clock.advance(8000);
  await service.sweep();
  expect(released).toEqual([jobId]);
  const stopped = service.show(PROJECT, jobId);
  expect(stopped).toMatchObject({ state: "timed_out", exitCode: null, costUsd: 0.125 });
  clock.advance(2000);
  await service.finish(jobId, { state: "timed_out", exitCode: null, outputTail: "progress\n" });
  expect(service.show(PROJECT, jobId)).toEqual({ ...stopped, outputTail: "progress\n" });
  const end = new Date(clock.now()).toISOString();
  const ack = { commandStartedAt, commandExitedAt: end, commandExitCode: -9, processesGone: true, finalAt: end, lastContactAt: end, stopCause: "timeout" } as const;
  await service.finish(jobId, { state: "timed_out", exitCode: null, outputTail: "", ack });
  const expected = { ...stopped, outputTail: "progress\n", ack };
  expect(service.show(PROJECT, undefined, attemptRef)).toEqual(expected);
  await service.finish(jobId, { state: "succeeded", exitCode: 0, outputTail: "late", ack: { ...ack, commandExitCode: 0, stopCause: "exit" } });
  expect(service.list(PROJECT)).toEqual([expected]);
  expect(released).toEqual([jobId]);
});

test("a bot variable reaches only the requesting job; not another bot or a later launch", async () => {
  await kit.v.load();
  const service = jobs(kit.hub);
  service.install(port);
  const value = "job-variable-canary";
  await kit.call(kit.ownerDevice, "vault_save", { kind: "env", scope: "project", ...PROJECT, envName: "ONLY_THIS", sealed: kit.sealToHub({ value }) });
  const request = { ...spec, secretName: "ONLY_THIS" };
  await expect(service.run(OTHER, request)).rejects.toThrow("no such vault");
  await service.run(PROJECT, request);
  await service.run(PROJECT, spec);
  expect(received).toEqual([sha256(value), undefined]);
  expect(JSON.stringify(kit.hub.db.all("SELECT * FROM model_free_jobs"))).not.toContain(value);
});

test("a variable kept for the orders that name it reaches only a job of such an order's agent", async () => {
  await kit.v.load();
  const service = jobs(kit.hub);
  service.install(port);
  const value = "job-named-canary";
  const saved = await kit.call<{ item: { itemId: string } }>(kit.ownerDevice, "vault_save", {
    kind: "env", scope: "project", ...PROJECT, envName: "NAMED_ONLY", sealed: kit.sealToHub({ value }), reach: "orders",
  });
  const named = workstream(kit.hub, PROJECT, "Train the model").workstreamId;
  const other = workstream(kit.hub, PROJECT, "Write the docs").workstreamId;
  nameOrder(kit.hub, kit.v.store.get(saved.item.itemId)!, named, { by: "lead:devbox/p1" });
  const request = { ...spec, secretName: "NAMED_ONLY" };
  await expect(service.run(PROJECT, request)).rejects.toThrow("NAMED_ONLY is kept for the orders that name it.");
  await expect(service.run(PROJECT, request, other)).rejects.toThrow("and this one doesn't");
  await expect(service.run(OTHER, request, named)).rejects.toThrow("no such vault");
  expect(received).toEqual([]);
  await service.run(PROJECT, request, named);
  expect(received).toEqual([sha256(value)]);
});

test("a shared setup variable reaches only the setup buffer, which is cleared after launch", async () => {
  await kit.v.load();
  const service = jobs(kit.hub);
  let buffer: Uint8Array | undefined;
  service.install({ ...port, async launch(...args) {
    buffer = args[4];
    await port.launch(...args);
  } });
  const value = "shared-setup-canary";
  const setupSecretName = "BOOTSTRAP";
  await kit.call(kit.ownerDevice, "vault_save", { kind: "env", scope: "project", ...OTHER, envName: setupSecretName,
    usedBy: [PROJECT], sealed: kit.sealToHub({ value }) });
  await expect(service.run(PROJECT, { ...spec, setupSecretName: "MISSING" })).rejects.toThrow("no such vault");
  const answer = await kit.call(kit.memberDevice, "job_run", { ...input, setupSecretName });
  expect(received).toEqual([undefined]);
  expect(setupReceived).toEqual([sha256(value)]);
  expect(buffer?.every((byte) => byte === 0)).toBeTrue();
  const visible = JSON.stringify([answer, kit.hub.db.all("SELECT * FROM model_free_jobs"), kit.hub.db.all("SELECT * FROM vault_audit")]);
  expect(visible).not.toContain(value);
  expect(visible).not.toContain(Buffer.from(value).toString("base64"));
});

test("job_run checks local files before sending only verified inputs and the setup variable name", async () => {
  const cwd = join(kit.home, "work");
  const tmp = join(kit.home, "scratch");
  mkdirSync(cwd);
  mkdirSync(tmp);
  const bytes = Buffer.alloc(1 << 20, 0xff);
  const file = { name: "bundle", path: "archive", sha256: sha256(bytes) };
  const scratch = { name: "plan", path: join(tmp, "plan"), sha256: sha256("plan") };
  const inline = { name: "inline", data: "eA==", sha256: sha256("x") };
  writeFileSync(join(cwd, file.path), bytes);
  writeFileSync(scratch.path, "plan");
  writeFileSync(join(kit.home, "outside"), bytes);
  symlinkSync("../outside", join(cwd, "link"));
  const frames: unknown[] = [];
  const run = (files: object[], extra = {}) => handle("worker", { id: 1, method: "tools/call", params: { name: "job_run",
    arguments: { ...spec, files, setupSecretName: "BOOTSTRAP", ...extra } } }, {
    pwd: cwd, cwd, tmp, thread: "job", sock: undefined, send: async (_socket, frame) => {
      frames.push(decodeLeadCall(frame.call));
      return { result: { ok: true } };
    },
  });
  for (const path of ["../outside", "link", join(kit.home, "outside")]) {
    expect(JSON.stringify(await run([{ ...file, path }]))).toContain("outside your working directory");
  }
  expect(JSON.stringify(await run([{ ...file, sha256: sha256("wrong") }]))).toContain("SHA-256 mismatch");
  expect(JSON.stringify(await run([{ ...file, data: inline.data }]))).toContain("exactly one");
  expect(JSON.stringify(await run([{ name: "missing", sha256: inline.sha256 }]))).toContain("exactly one");
  expect(JSON.stringify(await run([], { setupSecretFile: scratch.path }))).toContain("either setupSecretName or setupSecretFile");
  expect(frames).toBeEmpty();
  const result = await run([file, scratch, inline]);
  expect(result).toMatchObject({ result: { isError: false } });
  expect(JSON.stringify(result)).not.toContain(bytes.toString("base64").slice(0, 100));
  expect(frames).toEqual([{ op: "job_run", ...spec, timeoutSec: 7200, setupSecretName: "BOOTSTRAP", files: [
    { name: file.name, data: bytes.toString("base64"), sha256: file.sha256 },
    { name: scratch.name, data: "cGxhbg==", sha256: scratch.sha256 }, inline,
  ] }]);
  truncateSync(scratch.path, MAX_INPUT_BYTES);
  expect(JSON.stringify(await run([inline, scratch]))).toContain("16 MiB");
  expect(frames).toHaveLength(1);
});

test("CLI verifies setup inputs and seals binary producer bytes before any hub call carrying them", async () => {
  const { home, hub, tools } = kit;
  jobs(hub).install(port);
  const script = join(home, "setup.sh");
  const file = join(home, "payload");
  const secret = join(home, "private");
  const setupSecret = join(home, "setup-private");
  writeFileSync(script, setup);
  writeFileSync(file, "archive");
  writeFileSync(secret, privateBytes, { mode: 0o600 });
  writeFileSync(setupSecret, setupBytes, { mode: 0o600 });
  const base = ["run", "--size", spec.size, "--setup", script, "--setup-sha256", spec.setupSha256, "--command", spec.command];
  const args = [...base, "--secret-file", secret, "--setup-secret-file", setupSecret, "--runtime", "podman", "--ref", "cli-1"];
  const frames: unknown[] = [];
  tools.observe((_hub, _caller, _tool, fields) => { frames.push(fields); return undefined; });
  const keyFile = join(home, "client");
  writeFileSync(keyFile, hub.auth.keys.createKey("client", [{ role: "operate", machines: [PROJECT.machineId] }], "agent").key, { mode: 0o600 });
  const server = serve(hub, tools, 0);
  try {
    const cli = (...argv: string[]) => jobRequest([...argv, "--bot", "devbox/p1", "--workspace", `http://127.0.0.1:${server.port}`, "--key-file", keyFile]);
    await expect(cli(...args, "--input", `${file}:${sha256("other")}`)).rejects.toThrow("mismatch");
    await expect(cli(...args, "--setup-secret-name", "BOOTSTRAP")).rejects.toThrow("not both");
    expect(frames).toBeEmpty();
    const { job } = await cli(...args, "--input", `${file}:${sha256("archive")}`) as JobOutput;
    expect(frames[1]).toMatchObject({ runtime: "podman", timeoutSec: 7200, files: [{ name: "payload", sha256: sha256("archive"), data: "YXJjaGl2ZQ==" }] });
    expect(received).toEqual([sha256(privateBytes)]);
    expect(setupReceived).toEqual([sha256(setupBytes)]);
    expect(runtimes).toEqual(["podman"]);
    const trace = JSON.stringify([args, frames, job, hub.db.all("SELECT * FROM model_free_jobs")]);
    expect(trace).not.toContain("one-job-test-canary");
    expect(trace).not.toContain(privateBytes.toString("base64"));
    expect(trace).not.toContain("setup-only-canary");
    expect(trace).not.toContain(setupBytes.toString("base64"));
    expect(hub.db.all("SELECT * FROM vault_items")).toBeEmpty();
    expect(await cli("show", job.jobId)).toEqual({ job });
    expect(await cli("show", "--ref", "cli-1")).toEqual({ job });
    await expect(cli("show", job.jobId, "--ref", "cli-1")).rejects.toThrow("not both");
    expect(await cli("list")).toEqual({ jobs: [job] });
    expect(await cli("cancel", job.jobId)).toMatchObject({ job: { state: "cancelled" } });
    await kit.v.load();
    await kit.call(kit.ownerDevice, "vault_save", { kind: "env", scope: "project", ...PROJECT, envName: "BOOTSTRAP",
      sealed: kit.sealToHub({ value: setupBytes.toString() }) });
    const named = await cli(...base, "--setup-secret-name", "BOOTSTRAP");
    expect(named).toMatchObject({ job: { state: "running" } });
    expect(frames.at(-1)).toMatchObject({ setupSecretName: "BOOTSTRAP" });
    expect(JSON.stringify([frames, named])).not.toContain("setup-only-canary");
    expect(received.at(-1)).toBeUndefined();
    expect(setupReceived.at(-1)).toBe(sha256(setupBytes));
  } finally {
    await stop(server);
  }
});

test("worker and lead tools seal the local file and use only their attributed bot", async () => {
  const { hub, home } = kit;
  jobs(hub).install(port);
  registerLeadCalls(hub);
  const secretFile = join(home, "producer");
  const setupSecretFile = join(home, "setup-private");
  writeFileSync(secretFile, privateBytes, { mode: 0o600 });
  writeFileSync(setupSecretFile, setupBytes, { mode: 0o600 });
  for (const role of ["worker", "lead"] as const) {
    const agent = role === "worker" ? { kind: "task" as const, taskId: "T7" } : { kind: "lead" as const };
    const args = role === "worker" ? { ...spec, secretFile, runtime: "podman" } : { ...spec, setupSecretFile };
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "job_run", arguments: args } };
    const out = await handle(role, message, {
      pwd: home, cwd: home, tmp: home, sock: undefined, thread: "job", send: async (_socket, frame) => {
        expect(JSON.stringify(frame)).not.toContain("one-job-test-canary");
        expect(JSON.stringify(frame)).not.toContain(secretFile);
        expect(JSON.stringify(frame)).not.toContain(setupSecretFile);
        expect(JSON.stringify(frame)).not.toContain("setup-only-canary");
        const call = frame.call as LeadCall;
        check(agent, call.op);
        const result = await leadCalls(hub).handler(call.op)!({ agent, projectRef: PROJECT, by: "test" }, call);
        return { result: { op: call.op, ...result } };
      },
    });
    expect(out).toMatchObject({ result: { isError: false } });
    expect(JSON.stringify(out)).not.toContain("one-job-test-canary");
  }
  expect(received).toEqual([sha256(privateBytes), undefined]);
  expect(setupReceived).toEqual([undefined, sha256(setupBytes)]);
  expect(runtimes).toEqual(["podman", undefined]);
});

test("a failed release retry never masks or postpones an earlier running job deadline", async () => {
  const { hub, clock } = kit;
  const service = jobs(hub);
  const delays: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: Parameters<typeof setTimeout>[0], ms?: number, ...rest: unknown[]) => {
    delays.push(ms ?? 0);
    return realSetTimeout(fn, ms, ...rest);
  }) as typeof setTimeout;
  try {
    service.install({
      async launch() {},
      async release() {
        throw new Error("offline");
      },
    });
    const cancelled = await service.run(PROJECT, { ...spec, timeoutSec: 10 });
    await service.cancel(PROJECT, cancelled.jobId);
    // First failed release schedules a 1s retry; a second failed retry backs off to 2s.
    expect(delays.at(-1)).toBe(1000);
    clock.advance(1000);
    await service.sweep();
    expect(delays.at(-1)).toBe(2000);

    // Launching a 1s job must schedule its 1000ms deadline, not wait behind the 2000ms retry.
    const shortJob = await service.run(PROJECT, { ...spec, timeoutSec: 1 });
    expect(delays.at(-1)).toBe(1000);

    // Launching a longer 60s job after 300ms must keep the 700ms remaining deadline for shortJob.
    clock.advance(300);
    await service.run(PROJECT, { ...spec, timeoutSec: 60 });
    expect(delays.at(-1)).toBe(700);

    // At 1000ms, sweep times out shortJob and rejects any late success.
    clock.advance(700);
    await service.sweep();
    await service.finish(shortJob.jobId, { state: "succeeded", exitCode: 0, outputTail: "late" });
    expect(service.show(PROJECT, shortJob.jobId).state).toBe("timed_out");
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("in-flight release retries never spin the scheduler on launch or sibling release completion", async () => {
  const { hub, clock } = kit;
  const service = jobs(hub);
  let wake: { fn: () => void; ms: number } | undefined;
  let releaseAttempts = 0;
  let finishInFlight!: () => void;
  const inFlight = new Promise<void>((r) => {
    finishInFlight = r;
  });
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    wake = { fn, ms: ms ?? 0 };
    return wake as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = (() => {
    wake = undefined;
  }) as typeof clearTimeout;
  try {
    service.install({
      async launch() {},
      async release() {
        releaseAttempts++;
        if (releaseAttempts === 1) throw new Error("offline");
        if (releaseAttempts === 2) await inFlight;
        return 0;
      },
    });
    const stopped = await service.run(PROJECT, { ...spec, timeoutSec: 30 });
    await service.cancel(PROJECT, stopped.jobId);
    expect(wake?.ms).toBe(1000);

    // Advance to retryAt and start the second release attempt, keeping it in flight.
    clock.advance(1000);
    wake!.fn();
    expect(releaseAttempts).toBe(2);

    // Launching a 30s job while stopped's release retry is in flight must arm 30_000ms, never a 0ms loop.
    const running = await service.run(PROJECT, { ...spec, timeoutSec: 30 });
    expect(wake?.ms).toBe(30_000);

    // Cancelling the sibling job whose release finishes immediately must also leave no 0ms spin timer.
    await service.cancel(PROJECT, running.jobId);
    expect(wake).toBeUndefined();

    finishInFlight();
    await new Promise((r) => setImmediate(r));
    expect(service.show(PROJECT, stopped.jobId).state).toBe("cancelled");
    expect(wake).toBeUndefined();
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

test("a slow release retry at 1s keeps a running sibling's 2s deadline armed", async () => {
  const { hub, clock } = kit;
  const service = jobs(hub);
  let wake: { fn: () => void; ms: number } | undefined;
  let releaseCalls = 0;
  let finishSlowRetry!: () => void;
  const slowRetry = new Promise<void>((r) => {
    finishSlowRetry = r;
  });
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    wake = { fn, ms: ms ?? 0 };
    return wake as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = (() => {
    wake = undefined;
  }) as typeof clearTimeout;
  const fire = () => {
    const next = wake;
    wake = undefined;
    next!.fn();
  };
  try {
    service.install({
      async launch() {},
      async release(_project, jobId) {
        releaseCalls++;
        if (releaseCalls === 1) throw new Error("offline");
        if (releaseCalls === 2) await slowRetry;
        released.push(jobId);
        return 0;
      },
    });
    const stopped = await service.run(PROJECT, { ...spec, timeoutSec: 30 });
    await service.cancel(PROJECT, stopped.jobId);
    const sibling = await service.run(PROJECT, { ...spec, timeoutSec: 2 });
    expect(wake?.ms).toBe(1000);

    // At 1s, stopped's retry fires and stalls in flight; sibling's 2s deadline must stay armed for the remaining 1s.
    clock.advance(1000);
    fire();
    expect(releaseCalls).toBe(2);
    expect(service.hasTimer()).toBe(true);
    expect(wake?.ms).toBe(1000);

    // At 2s, while stopped's retry is still in flight, sibling's deadline fires and times it out.
    clock.advance(1000);
    fire();
    await new Promise((r) => setImmediate(r));
    expect(service.show(PROJECT, sibling.jobId).state).toBe("timed_out");

    // At 2.1s, a late success for sibling is rejected.
    clock.advance(100);
    await service.finish(sibling.jobId, { state: "succeeded", exitCode: 0, outputTail: "late" });
    expect(service.show(PROJECT, sibling.jobId).state).toBe("timed_out");

    finishSlowRetry();
    await new Promise((r) => setImmediate(r));
    expect(service.show(PROJECT, stopped.jobId).state).toBe("cancelled");
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});
