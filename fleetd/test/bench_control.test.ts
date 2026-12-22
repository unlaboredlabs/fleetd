import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { Controller } from "../src/bench_control/index.ts";
import { fixedHub, startGuest } from "../src/bench_control/guest.ts";
import { Authority, type Approval, type Enrollment, type Observation, type Observer, type Scope, token } from "../src/bench_control/authority.ts";
import { encodePack, unpack } from "../src/bench_control/gate.ts";
import { benchScopeTLS, openBenchScope, serveBenchScope, serveBenchScopeTLS, type Open } from "../src/bench_control/scope.ts";
import { certificateRefused } from "../src/bench_control/refusal.ts";
import { privateLink } from "../src/bench_control/tls.ts";
import { assertPrivateAssignment, BENCH_MACHINE_ID, privateHash, privatePolicy, sha256, type PrivateAssignment } from "../src/bench_git/contract.ts";
import { startPrivateTrial } from "../src/bench_witness/index.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { link } from "../src/hub/link/index.ts";
import type { BenchWitness } from "../src/hub/train/bench_evidence.ts";
import { jcs } from "../src/hub/train/bench_jcs.ts";
import { advanceCheckout } from "../src/node/sessions/bench.ts";
import type { SessionRow } from "../src/node/sessions/store.ts";
import { ensure } from "../src/node/worktree/index.ts";
import { CAP_EXACT_REVIEW } from "../src/shared/node_link.ts";
import type { SessionLaunch } from "../src/shared/sessions.ts";
import { privateCertificate } from "./bench_git/fixture.ts";
import { certificates, loopback, origins } from "./bench_tls.ts";
import { fixtureControlsSha256, witnessOptions } from "./bench_witness/fixture.ts";
import { FakeNode, type FakeNodeOptions, nodeKey } from "./fake-node.ts";
import { memoryHubDb, tempHome } from "./helpers.ts";
import { GIT_ENV, PROJECT } from "./train_kit.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const certificate = privateCertificate();
const bootstrap = token();
const deadlineMs = Date.now() + 300000;
const binding = { workspaceId: "ws", botId: JSON.stringify([PROJECT.machineId, PROJECT.projectId]), attemptRef: "practice",
  jobId: "job", allocationId: "allocation", manifestSha256: sha256("manifest") };
const expectation = { profile: "offline-native-private-git-v1", workspaceId: binding.workspaceId, botId: binding.botId,
  attemptRef: binding.attemptRef, manifestSha256: binding.manifestSha256, expiresMs: deadlineMs, timeoutSec: 360 };
const approval: Approval = { originalPrompt: "Update the greeting.", sessionUids: [7001, 7002, 7003, 7004, 7005, 7006], repoId: "repo", expectation,
  assignment: { profile: "offline-native-private-git-v1", trialId: "practice", project: PROJECT, order: "W1", slug: "private/practice",
    endpoint: "https://git.bench.invalid", serviceSha256: certificate.serviceSha256, repositoryId: 7,
    policySha256: privateHash(privatePolicy(fixtureControlsSha256)), base: "a".repeat(40), baseTree: "b".repeat(40),
    snapshotTags: ["refs/tags/input"], branch: "fleetd/T1-bench" } };
const enrollment: Enrollment = { target: { expectation, binding, deadlineMs }, trialId: "practice", project: PROJECT, repoId: "repo" };
const observe: Observer = async query => ({ ...query, state: "starting", seq: 0, digest: null, observedAtMs: Date.now(), expiresMs: Date.now() + 30000 });
type Grant = { ticket: string; controlToken: string; expiresMs: number };
const reply = async (response: Response) => (await response.json() as { result: Record<string, unknown> }).result;

function fixture(open?: Open, observer = observe, pinned = approval) {
  const home = tempHome();
  const hub = new Hub({ home: home.dir, listen: { host: "127.0.0.1", port: 0 } }, memoryHubDb(), { now: Date.now });
  const revoked = new AbortController();
  const unexpected = async (): Promise<never> => { throw new Error("Unscheduled operation"); };
  const scope = async (identity: PrivateAssignment): Promise<Scope> => ({
    publisher: { identity, snapshot: unexpected, fetch: unexpected, write: unexpected },
    supervisor: {
      signal: revoked.signal, verify: async () => true, acknowledge: async row => privateHash(row), cancel: () => revoked.abort(),
      witness: unexpected, record: unexpected, reviewFile: unexpected, nextSubmission: unexpected,
      reconcile: unexpected, canRepair: unexpected, requestRetirement: unexpected,
    },
  });
  const lines: string[] = [];
  const controller = new Controller(hub, pinned, bootstrap, open ?? scope, observer, line => lines.push(line));
  cleanup.push(async () => { controller.cancel(); await link(hub).stop(0); hub.db.close(); home.done(); });
  const post = (name: string, value: object, bearer: string) => {
    const body = JSON.stringify(value);
    const path = `/bench/v1/${name}`;
    const headers = { "content-type": "application/json", "content-length": `${Buffer.byteLength(body)}`, authorization: `Bearer ${bearer}` };
    return controller.request(new Request(`https://hub.bench.invalid${path}`, { method: "POST", body, headers }), path);
  };
  const enroll = (target = enrollment, bearer = bootstrap) => post("enroll", target, bearer);
  return { hub, controller, post, enroll, revoked, scope, lines };
}

test.each([["wrong trial", "assignment_mismatch"], ["expired", "deadline_too_close"], ["no scope", ""], ["wrong job", "observe_receipt"],
  ["stale", "observe_receipt"], ["nonce", "observe_receipt"], ["already running", "observe_receipt"], ["sealed", "observe_receipt"],
])("enrollment refuses %s", async (fault, code) => {
  const { hub, enroll, lines } = fixture(undefined, async query => {
    const receipt = await observe(query, hub.shutdown.signal);
    if (fault === "nonce") receipt.nonce = crypto.randomUUID();
    if (fault === "stale") receipt.expiresMs = Date.now();
    if (fault === "already running") receipt.state = "running";
    if (fault === "sealed") Object.assign(receipt, { state: "sealed" });
    if (fault === "wrong job") receipt.target.binding.jobId = "other";
    return receipt;
  });
  const target = structuredClone(enrollment);
  if (fault === "wrong trial") target.trialId = "other";
  if (fault === "expired") target.target.deadlineMs = Date.now() - 1;
  const result = await enroll(target, fault === "no scope" ? token() : bootstrap);
  expect(result.status).toBe(403);
  expect(await result.text()).toBe(code ? JSON.stringify({ refused: code }) : "");
  expect(lines).toHaveLength(code ? 2 : 0);
  expect(hub.auth.nodes.openEnrollTokens()).toHaveLength(0);
});

test.each([-2001, -2000, -1000, -23, 23, 1000, 2000, 2001])("observer clock offset %d ms at enrollment", async offset => {
  let now = Date.now();
  const observedAtMs = now + offset;
  const { hub, enroll, controller, lines } = fixture(undefined, async query => ({ ...query, state: "starting", seq: 0, digest: null,
    observedAtMs, expiresMs: observedAtMs + 1000 }));
  hub.clock.now = () => now;
  const response = await enroll();
  if (Math.abs(offset) > 2000) {
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ refused: "receipt_clock", differenceMs: offset, allowedMs: 2000 });
    const at = new Date(now).toISOString();
    expect(lines).toEqual([`${at} enrollment received`,
      `${at} enrollment refused: receipt_clock differenceMs=${offset} allowedMs=2000`]);
    expect(hub.auth.nodes.openEnrollTokens()).toHaveLength(0);
    return;
  }
  expect(response.status).toBe(200);
  now += 999;
  expect(controller.canLink()).toBeTrue();
  now++;
  expect(() => controller.canLink()).toThrow();
});

test.each([2000, 2001])("cloud start %d ms ahead of the controller", async offset => {
  const now = deadlineMs - expectation.timeoutSec * 1000 - offset;
  const { hub, enroll } = fixture(undefined, async query => ({ ...query, state: "starting", seq: 0, digest: null,
    observedAtMs: now, expiresMs: now + 30000 }));
  hub.clock.now = () => now;
  const response = await enroll();
  expect(response.status).toBe(offset === 2000 ? 200 : 403);
  if (offset > 2000) expect(await response.json()).toEqual({ refused: "assignment_mismatch", differenceMs: offset, allowedMs: 2000 });
});

test.each(["body", "assignment_mismatch", "deadline_too_close", "scope_connection", "observe_receipt", "receipt_clock",
  "supervisor_verification", "record_acknowledgement", "already_used"])("a refusal at %s names only that check and cancels the attempt", async code => {
  const secret = `planted-${token()}`;
  const fail = async (): Promise<never> => { throw new Error(secret); };
  const { hub, enroll, post, revoked, scope, lines } = fixture(async identity => {
    if (code === "scope_connection") return fail();
    const granted = await scope(identity);
    if (code === "supervisor_verification") granted.supervisor.verify = fail;
    if (code === "record_acknowledgement") granted.supervisor.acknowledge = fail;
    return granted;
  }, async query => {
    if (code === "observe_receipt") return fail();
    const receipt = await observe(query, hub.shutdown.signal);
    if (code === "receipt_clock") receipt.observedAtMs += 60000;
    return receipt;
  });
  const now = Date.now();
  hub.clock.now = () => now;
  if (code === "already_used") hub.db.conn.query("INSERT INTO bench_consumed(id) VALUES ('bootstrap')").run();
  const target = structuredClone(enrollment);
  if (code === "deadline_too_close") target.target.deadlineMs = now;
  const response = await (code === "body" ? post("enroll", { secret: secret.repeat(2000) }, bootstrap) :
    enroll(code === "assignment_mismatch" ? { ...target, repoId: secret } : target));
  expect(response.status).toBe(403);
  const answer = await response.text();
  expect(JSON.parse(answer).refused).toBe(code);
  expect(lines).toHaveLength(2);
  const at = new Date(now).toISOString();
  expect(lines[0]).toBe(`${at} enrollment received`);
  expect(lines[1]).toStartWith(`${at} enrollment refused: ${code}`);
  for (const value of [secret, bootstrap, sha256(bootstrap)]) expect(answer + lines.join("\n")).not.toContain(value);
  expect(hub.shutdown.signal.aborted).toBeTrue();
  if (["observe_receipt", "receipt_clock", "supervisor_verification", "record_acknowledgement"].includes(code)) {
    expect(revoked.signal.aborted).toBeTrue();
  }
  expect(hub.auth.nodes.openEnrollTokens()).toHaveLength(0);
  expect(await (await enroll()).text()).toBe("");
  expect(lines).toHaveLength(2);
});

test("clock skew never permits a replay, sequence rollback or changed digest", async () => {
  const { hub, scope, controller } = fixture();
  const now = Date.now();
  hub.clock.now = () => now;
  const observedAtMs = now - 23;
  let seq = 0;
  let digest: string | null = null;
  let replay = false;
  let last: Awaited<ReturnType<Observer>>;
  const authority = new Authority(hub, enrollment, await scope(assignment), async query => {
    if (!replay) last = { ...query, state: seq ? "running" : "starting", observedAtMs, expiresMs: observedAtMs + 30000, seq, digest };
    return last;
  }, controller.cancel);
  expect(await authority.refresh()).toBe("starting");
  seq = 2;
  digest = sha256("tip");
  expect(await authority.refresh()).toBe("running");
  replay = true;
  await expect(authority.refresh()).rejects.toThrow();
  replay = false;
  digest = sha256("different");
  await expect(authority.refresh()).rejects.toThrow();
  seq = 1;
  await expect(authority.refresh()).rejects.toThrow();
});

test("skew cannot extend a grant through acknowledgement or past its deadline", async () => {
  const { hub, scope, controller } = fixture();
  let now = deadlineMs - 90000;
  hub.clock.now = () => now;
  const granted = await scope(assignment);
  let delay = 0;
  granted.supervisor.acknowledge = async row => { now += delay; return privateHash(row); };
  let observedAtMs = now - 1000;
  let expiresMs = observedAtMs;
  const authority = new Authority(hub, enrollment, granted, async query => ({ ...query, state: "starting", seq: 0, digest: null,
    observedAtMs, expiresMs }), controller.cancel);
  await expect(authority.refresh()).rejects.toThrow();
  expiresMs = observedAtMs + 60001;
  await expect(authority.refresh()).rejects.toThrow();
  now = deadlineMs - 30000;
  observedAtMs = now - 1000;
  expiresMs = deadlineMs + 1;
  await expect(authority.refresh()).rejects.toThrow();
  expiresMs = observedAtMs + 1000;
  delay = 1000;
  await expect(authority.refresh()).rejects.toThrow();
  delay = 0;
  expiresMs = deadlineMs;
  expect(await authority.refresh()).toBe("starting");
  now = deadlineMs;
  expect(() => authority.live()).toThrow();
});

test("enrollment cannot issue a ticket without the full independent supervisor scope", async () => {
  const { scope } = fixture();
  const { enroll, hub } = fixture(async identity => {
    const granted = await scope(identity);
    Reflect.deleteProperty(granted.supervisor, "reconcile");
    return granted;
  });
  expect((await enroll()).status).toBe(403);
  expect(hub.auth.nodes.openEnrollTokens()).toHaveLength(0);
});

test("bootstrap is consumed once and revocation immediately closes the callback and join scopes", async () => {
  const { enroll, post, hub, revoked, controller, lines } = fixture();
  const result = await enroll();
  expect(result.status).toBe(200);
  const { expiresMs, controlToken, ticket } = await result.json() as Grant;
  expect(expiresMs).toBeLessThanOrEqual(Date.now() + 60000);
  expect(await (await enroll(enrollment, token())).text()).toBe("");
  const again = await enroll();
  expect(again.status).toBe(403);
  expect(await again.json()).toEqual({ refused: "already_used" });
  expect(lines.map(line => line.slice(25))).toEqual(["enrollment received", "enrollment issued", "enrollment received",
    "enrollment refused: already_used"]);
  for (const value of [bootstrap, controlToken, ticket]) expect(lines.join("\n")).not.toContain(value);
  expect(controller.canLink()).toBeTrue();
  expect((await post("control", {}, bootstrap)).status).toBe(403);
  revoked.abort("sealed");
  expect((await post("control", {}, controlToken)).status).toBe(403);
  expect(controller.canLink()).toBeFalse();
  expect(hub.auth.nodes.openEnrollTokens()).toHaveLength(0);
});

test("noncanonical packs, wrong sizes and wrong hashes are refused", () => {
  const pack = { size: 1, data: "YQ==", sha256: sha256("a") };
  expect(unpack(pack).toString()).toBe("a");
  for (const wrong of [{ data: "YQ" }, { size: 2 }, { sha256: sha256("b") }]) expect(() => unpack({ ...pack, ...wrong })).toThrow();
});

const assignment = { ...approval.assignment, binding, deadlineMs };
const tlsDeadline = deadlineMs + 86400000;

test("only four distinct portless HTTPS names and the fixed issue path are valid", () => {
  expect(fixedHub(origins)).toBe(origins.trial.origin);
  for (const origin of ["http://hub.bench.invalid", "https://hub.bench.invalid:443", "https://10.0.0.1", "https://hub.bench.invalid/",
    "https://user@hub.bench.invalid", origins.trial.evidence.origin, origins.integrity.relay.origin, new URL(origins.issuer.url).origin]) {
    expect(() => fixedHub({ ...origins, trial: { ...origins.trial, origin } })).toThrow();
  }
  expect(() => fixedHub({ ...origins, issuer: { url: origins.issuer.url + "?other" } })).toThrow();
});

test("QA hostnames accept only the assigned observation and scope ports", () => {
  expect(privateLink("observer.bench.example:8443", 8443)).toEqual({ host: "observer.bench.example", port: 8443 });
  expect(privateLink("scope.bench.example:8444", 8444)).toEqual({ host: "scope.bench.example", port: 8444 });
  expect(privateLink("203.0.113.1:8444", 8444)).toEqual({ host: "203.0.113.1", port: 8444 });
  expect(privateLink("[2001:db8::1]:8443", 8443)).toEqual({ host: "2001:db8::1", port: 8443 });
  for (const address of ["qa.bench.example:443", "qa.bench.example:8444", "https://qa.bench.example:8443", "user@qa.bench.example:8443",
    "qa.bench.example/:8443", "qa.bench.example:8443?url=other", "localhost:8443", "10.0.0.1", "observer.bench.example"]) {
    expect(() => privateLink(address, 8443)).toThrow();
  }
});

test("the guest and owner refuse invalid links, mismatched keys and leaves extending beyond the deadline", async () => {
  const { guest, owner } = certificates(tlsDeadline);
  const config = { ...guest, approval, bootstrap };
  expect(() => startGuest(config)).toThrow();
  await expect(serveBenchScopeTLS({ ...owner, deadlineMs }, fixture().scope)).rejects.toThrow();
  const pinned = { ...approval, expectation: { ...expectation, expiresMs: tlsDeadline } };
  expect(() => startGuest({ ...config, approval: pinned, tls: { ...guest.tls, key: owner.key } })).toThrow();
  const stale = { ...config, approval: pinned, scopeServerSha256: guest.scope.serverSha256 };
  expect(() => startGuest(stale)).toThrow();
  for (const address of ["10.0.0.1", "qa.bench.example", "qa.bench.example:22"]) {
    expect(() => startGuest({ ...config, approval: pinned, observation: { ...guest.observation, address } })).toThrow();
    expect(() => startGuest({ ...config, approval: pinned, scope: { ...guest.scope, address } })).toThrow();
  }
});

test("one bundled stdin-only entry starts clean twice, rejects private routes and erases its home on SIGTERM", async () => {
  const home = tempHome();
  cleanup.push(home.done);
  const bundle = join(home.dir, "bench-controller.js");
  const build = Bun.spawnSync([process.execPath, "build", "--target=bun", `--outfile=${bundle}`, "src/bench_control/guest.ts"],
    { cwd: join(import.meta.dir, "..") });
  expect(build.exitCode).toBe(0);
  const pinned = { ...approval, expectation: { ...expectation, expiresMs: tlsDeadline } };
  const homes = () => readdirSync(home.dir).filter(file => file.startsWith("bench-control-"));
  const used = new Set<string>();
  for (let attempt = 0; attempt < 2; attempt++) {
    const { guest } = certificates(tlsDeadline);
    const config = { ...guest, approval: pinned, bootstrap: token() };
    const child = Bun.spawn([process.execPath, bundle], { cwd: home.dir, env: { TMPDIR: home.dir },
      stdin: new Blob([JSON.stringify(config)]), stdout: "pipe", stderr: "pipe" });
    try {
      const reader = child.stdout.getReader();
      const line = async () => new TextDecoder().decode((await reader.read()).value);
      expect(await line()).toBe("ready\n");
      expect(homes()).toHaveLength(1);
      const directory = join(home.dir, homes()[0]!);
      expect(statSync(join(directory, "hub")).mode & 0o777).toBe(0o700);
      used.add(directory);
      const request = (path: string, host = "hub.bench.invalid") => fetch(`https://127.0.0.1:${guest.listen.port}${path}`, {
        method: "POST", headers: { host, authorization: `Bearer ${config.bootstrap}` }, body: "{}",
        tls: { ca: guest.observation.ca }, proxy: false, redirect: "error", keepalive: false,
      });
      for (const path of ["/node/link", "/bench/v1/enroll?forward=1", "/bench/v1/observe", "/bench/v1/issue", "/bench/v1/evidence",
        "/bench/v1/duplex", "/bench/v1/grade", "/bench/v1/scope", "/api"]) expect((await request(path)).status).toBe(403);
      expect((await request("/bench/v1/enroll", "issuer.bench.invalid")).status).toBe(403);
      child.kill("SIGTERM");
      expect(await line()).toBe("stopped\n");
      expect(await child.exited).toBe(1);
      expect((await new Response(child.stderr).text()).length).toBe(0);
      expect(homes()).toEqual([]);
    } finally { if (child.exitCode === null) child.kill(); }
  }
  expect(used.size).toBe(2);
  const { guest, owner } = certificates(tlsDeadline);
  const refused = Bun.spawnSync([process.execPath, bundle], { cwd: home.dir, env: { TMPDIR: home.dir },
    stdin: Buffer.from(JSON.stringify({ ...guest, approval: pinned, bootstrap: token(), tls: { ...guest.tls, key: owner.key } })) });
  expect(refused.stdout.toString()).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]{12}Z start refused: certificate\n$/);
  expect([refused.exitCode, refused.stderr.toString()]).toEqual([1, "Bench controller unavailable\n"]);
}, 15000);

test("scope mTLS carries a 32 MiB pack once and fences both ends when the owner disconnects", async () => {
  const { guest, owner } = certificates(tlsDeadline);
  cleanup.push(loopback().close);
  const { scope } = fixture();
  const identity = { ...assignment, deadlineMs: tlsDeadline };
  const granted = await scope(identity);
  const raw = Buffer.alloc(32 << 20, 42);
  granted.publisher.fetch = async () => raw;
  const started = Promise.withResolvers<void>();
  granted.supervisor.verify = () => { started.resolve(); return new Promise(() => {}); };
  const server = await serveBenchScopeTLS(owner, async () => granted);
  cleanup.push(server.close);
  const connect = benchScopeTLS({ ...guest.observation, address: guest.scope.address }, guest.scope.serverSha256, tlsDeadline);
  const signal = new AbortController().signal;
  const client = await connect(identity, signal);
  await expect(connect(identity, signal)).rejects.toThrow();
  expect(sha256(await client.publisher.fetch({}))).toBe(sha256(raw));
  const pending = client.supervisor.verify(identity);
  await started.promise;
  server.close();
  await expect(pending).rejects.toThrow();
  expect(client.supervisor.signal.aborted).toBeTrue();
  expect(granted.supervisor.signal.aborted).toBeTrue();
}, 15000);

test.each(["client", "server"])("scope mTLS refuses a wrong %s pin before open", async side => {
  const { guest, owner } = certificates(tlsDeadline);
  cleanup.push(loopback().close);
  let opened = false;
  const wrong = sha256("another trial");
  if (side === "client") owner.clientSha256 = wrong;
  else guest.scope.serverSha256 = wrong;
  const server = await serveBenchScopeTLS(owner, async () => { opened = true; throw new Error(); });
  cleanup.push(server.close);
  const connect = benchScopeTLS({ ...guest.observation, address: guest.scope.address }, guest.scope.serverSha256, tlsDeadline);
  await expect(connect({ ...assignment, deadlineMs: tlsDeadline }, new AbortController().signal)).rejects.toThrow();
  expect(opened).toBeFalse();
});

/** The real guest with its scope and observer, reached over the network as QA's edge would. */
async function served(fault?: string) {
  const { guest, owner, observer } = certificates(tlsDeadline);
  const links = loopback();
  cleanup.push(links.close);
  const other = fault?.endsWith("_certificate") ? certificates(tlsDeadline) : undefined;
  const granted = await fixture().scope({ ...assignment, deadlineMs: tlsDeadline });
  if (fault !== "scope_connection") {
    const server = await serveBenchScopeTLS(fault === "scope_certificate" ? { ...other!.owner, address: owner.address } : owner, async () => granted);
    cleanup.push(server.close);
  }
  if (fault !== "observe_receipt") {
    const observation = Bun.serve({ hostname: "127.0.0.1", port: links.observer, tls: fault === "observe_certificate" ? other!.observer : observer,
      fetch: async request => Response.json(await observe(await request.json() as Observation, request.signal)) });
    cleanup.push(async () => { await observation.stop(true); });
  }
  const pinned = { ...approval, expectation: { ...expectation, expiresMs: tlsDeadline, timeoutSec: 87000 } };
  const lines: string[] = [];
  const controller = startGuest({ ...guest, approval: pinned, bootstrap }, line => lines.push(line));
  cleanup.push(async () => { controller.cancel(); await controller.stopped; });
  const address = `127.0.0.1:${guest.listen.port}`;
  const tls = { ca: guest.observation.ca };
  const headers = { host: "hub.bench.invalid" };
  // The guest's certificates last a day: a deadline before they end is too close.
  const end = fault === "deadline_too_close" ? deadlineMs : tlsDeadline;
  const enroll = () => fetch(`https://${address}/bench/v1/enroll`, { method: "POST",
    body: JSON.stringify({ ...enrollment, target: { expectation: pinned.expectation, binding, deadlineMs: end } }),
    headers: { ...headers, authorization: `Bearer ${bootstrap}`, "content-type": "application/json" },
    tls, proxy: false, redirect: "error", keepalive: false });
  const dial = () => new WebSocket(`wss://${address}/node/link`, { tls, headers });
  const plain = (host = headers.host, query = "") => fetch(`https://${address}/node/link${query}`, { headers: { host }, tls, proxy: false, keepalive: false });
  const events = () => lines.map(line => {
    expect(new Date(line.slice(0, 24)).toISOString()).toBe(line.slice(0, 24));
    return line.slice(25);
  });
  return { controller, enroll, dial, plain, events, granted };
}

test.each(["scope_connection", "scope_certificate", "observe_receipt", "observe_certificate", "deadline_too_close",
])("the real guest delivers the %s refusal before it closes", async code => {
  const { controller, enroll, events } = await served(code);
  const response = await enroll();
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ refused: code });
  expect(await controller.stopped).toBeFalse();
  expect(events()).toEqual(["enrollment received", `enrollment refused: ${code}`]);
});

test("a certificate from the future is a refused certificate", () => {
  expect(certificateRefused({ code: "CERT_NOT_YET_VALID" })).toBeTrue();
  expect(certificateRefused({ code: "ECONNREFUSED" })).toBeFalse();
  expect(certificateRefused()).toBeFalse();
});

test.each(["hello", "protocol", "signature", "ticket_unknown", "ticket_expired", "machine_mismatch", "reserved_id", "no_ticket", "not_open",
  "not_websocket", "trial_ended", "record_acknowledgement"])("a node's join refused at %s is journaled without its secrets", async code => {
  const { enroll, dial, plain, events, granted, controller } = await served();
  if (code === "not_open") {
    const early = await plain();
    expect([early.status, await early.text()]).toEqual([403, ""]);
    expect(events()).toEqual(["node join received", "node join refused: not_open"]);
    return;
  }
  const issued = await enroll();
  expect(issued.status).toBe(200);
  const { ticket } = await issued.json() as Grant;
  const later = () => {
    const at = Date.now() + 61000;
    const clock = spyOn(Date, "now").mockImplementation(() => at);
    cleanup.push(() => clock.mockRestore());
  };
  if (code === "record_acknowledgement") granted.supervisor.acknowledge = async () => { throw new Error(ticket); };
  if (code === "trial_ended") later();
  if (code === "trial_ended" || code === "not_websocket") {
    const response = await plain();
    expect([response.status, await response.text()]).toEqual([403, ""]);
  } else {
    const key = nodeKey();
    const wrong = `fle_${"a".repeat(52)}`;
    const options: FakeNodeOptions = { key, enrollToken: ticket,
      ...(code === "protocol" ? { protocol: 9999 } : {}), ...(code === "machine_mismatch" ? { machineId: "other" } : {}),
      ...(code === "reserved_id" ? { machineId: "hosted" } : {}),
      ...(code === "ticket_unknown" ? { enrollToken: wrong } : {}), ...(code === "no_ticket" ? { enrollToken: undefined } : {}),
      ...(code === "signature" ? { key: { ...key, sign: nodeKey().sign } } : {}),
      // The link opens in time; the ticket runs out before its hello.
      ...(code === "ticket_expired" ? { key: { ...key, sign: (nonce: string) => { later(); return key.sign(nonce); } } } : {}) };
    if (code === "hello") {
      const socket = dial();
      const closed = new Promise(resolve => socket.addEventListener("close", resolve));
      socket.addEventListener("message", () => socket.send(ticket));
      await closed;
    } else await new FakeNode(dial(), options).closed;
    for (const value of [key.pubKey, wrong]) expect(events().join("\n")).not.toContain(value);
  }
  if (code === "record_acknowledgement") expect(await controller.stopped).toBeFalse();
  expect(events()).toEqual(["enrollment received", "enrollment issued", "node join received", `node join refused: ${code}`]);
  expect(events().join("\n")).not.toContain(ticket);
});

test("a join at another Host or URL is refused and journaled", async () => {
  const { plain, events } = await served();
  for (const response of [await plain("issuer.bench.invalid"), await plain(undefined, "?planted-secret")]) {
    expect([response.status, await response.text()]).toEqual([403, ""]);
  }
  expect(events()).toEqual(["node join received", "node join refused: wrong_address", "node join received", "node join refused: wrong_address"]);
});

test("an enrolled node is journaled, and its later links are not joins", async () => {
  const { enroll, dial, plain, events } = await served();
  const { ticket } = await (await enroll()).json() as Grant;
  const node = new FakeNode(dial(), { enrollToken: ticket });
  await node.tag("welcome");
  node.close();
  await node.closed;
  expect((await plain()).status).toBe(403);
  expect(events()).toEqual(["enrollment received", "enrollment issued", "node join received", "node enrolled"]);
});

test.each(["expired", "closed"])("a ticket left unused is journaled as %s", async why => {
  let now = Date.now();
  const { hub, enroll, lines, controller } = fixture(async identity => {
    const granted = await fixture().scope(identity);
    // Issuing takes all but 50 ms of the ticket's minute.
    granted.supervisor.acknowledge = async row => { if (row.event === "enrollmentIssued") now += 59950; return privateHash(row); };
    return granted;
  }, async query => ({ ...query, state: "starting", seq: 0, digest: null, observedAtMs: now, expiresMs: now + 60000 }));
  hub.clock.now = () => now;
  expect((await enroll()).status).toBe(200);
  if (why === "expired") await Bun.sleep(100);
  controller.cancel();
  expect(lines.map(line => line.slice(25))).toEqual(["enrollment received", "enrollment issued", `ticket unused: ${why}`]);
});

test("strangers' dials cannot fill the journal", async () => {
  const { controller, lines } = fixture();
  for (let dial = 0; dial < 200; dial++) controller.dialed(true, () => true);
  expect(lines).toHaveLength(100);
});

async function owner() {
  const home = tempHome();
  cleanup.push(home.done);
  const path = join(home.dir, "owner.sock");
  const { scope, revoked } = fixture();
  const granted = await scope(assignment);
  const server = await serveBenchScope(path, async () => granted);
  cleanup.push(server.close);
  const connect = (identity = assignment) => openBenchScope(path, identity, new AbortController().signal);
  return { path, granted, revoked, connect, server };
}

test("scope requires a private owner socket and an exact assignment, even on first use", async () => {
  const { path, connect, revoked } = await owner();
  chmodSync(path, 0o660);
  await expect(connect()).rejects.toThrow();
  chmodSync(path, 0o600);
  await expect(connect({ ...assignment, trialId: "different" })).rejects.toThrow();
  expect(revoked.signal.aborted).toBeTrue();
  await expect(connect()).rejects.toThrow();
});

test("aborting during open cancels owner setup and any late scope", async () => {
  const home = tempHome();
  cleanup.push(home.done);
  const path = join(home.dir, "owner.sock");
  const { scope, revoked } = fixture();
  const opening = Promise.withResolvers<AbortSignal>();
  const shutdown = new AbortController();
  const server = await serveBenchScope(path, async (identity, signal) => {
    opening.resolve(signal);
    await new Promise(resolve => signal.addEventListener("abort", resolve));
    return scope(identity);
  });
  cleanup.push(server.close);
  const pending = openBenchScope(path, assignment, shutdown.signal);
  const ownerSignal = await opening.promise;
  const cancelled = new Promise(resolve => revoked.signal.addEventListener("abort", resolve));
  shutdown.abort();
  await expect(pending).rejects.toThrow();
  await cancelled;
  expect(ownerSignal.aborted).toBeTrue();
});

test("scope refuses a second peer, matches concurrent replies and preserves absent vs null review files", async () => {
  const { granted, connect, revoked } = await owner();
  const blocked = Promise.withResolvers<string | undefined>();
  granted.supervisor.reviewFile = async (_, file) => file === "missing" ? blocked.promise : null;
  const { supervisor } = await connect();
  await expect(connect()).rejects.toThrow();
  const missing = supervisor.reviewFile(assignment.base, "missing");
  expect(await supervisor.reviewFile(assignment.base, "empty")).toBeNull();
  blocked.resolve(undefined);
  expect(await missing).toBeUndefined();
  const cancelled = new Promise(resolve => revoked.signal.addEventListener("abort", resolve));
  supervisor.cancel();
  await cancelled;
  expect(supervisor.signal.aborted).toBeTrue();
});

test.each(["retire", "constructor", "grade", "open"])("scope never dispatches %s as a scoped operation", async op => {
  const { path, granted, revoked } = await owner();
  let invoked = false;
  Object.assign(granted.supervisor, { [op]: () => { invoked = true; } });
  const socket = createConnection(path);
  socket.write(JSON.stringify([1, "open", assignment]) + "\n");
  await new Promise(resolve => socket.once("data", resolve));
  socket.write(JSON.stringify([2, op, {}]) + "\n");
  await new Promise(resolve => socket.once("close", resolve));
  expect(invoked).toBeFalse();
  expect(revoked.signal.aborted).toBeTrue();
});

test("owner loss aborts the controller and rejects pending and future calls", async () => {
  const { connect, granted, server } = await owner();
  const started = Promise.withResolvers<void>();
  granted.supervisor.verify = () => { started.resolve(); return new Promise(() => {}); };
  const { supervisor } = await connect();
  const pending = supervisor.verify(assignment);
  await started.promise;
  server.close();
  await expect(pending).rejects.toThrow("Bench scope unavailable");
  expect(supervisor.signal.aborted).toBeTrue();
  await expect(supervisor.verify(assignment)).rejects.toThrow();
});

test("a separate controller can exit after retirement acceptance without cancelling the owner", async () => {
  const { granted, revoked, path, server } = await owner();
  let requested = false;
  granted.supervisor.requestRetirement = async () => { requested = true; return true; };
  const child = Bun.spawn([process.execPath, "-e", `
    import { openBenchScope } from ${JSON.stringify(import.meta.resolve("../src/bench_control/scope.ts"))};
    const shutdown = new AbortController();
    const { supervisor } = await openBenchScope(${JSON.stringify(path)}, ${JSON.stringify(assignment)}, shutdown.signal);
    shutdown.abort();
    process.exit(await supervisor.requestRetirement({}) === true ? 0 : 1);
  `], { stderr: "ignore" });
  expect(await child.exited).toBe(0);
  server.close();
  expect(requested).toBeTrue();
  expect(revoked.signal.aborted).toBeFalse();
});

async function connected(project = PROJECT, bot = [project.machineId, project.projectId]) {
  const { machineId } = project;
  const bound = { ...binding, botId: JSON.stringify(bot) };
  const home = tempHome();
  const writer = join(home.dir, "writer");
  const scratch = join(home.dir, "scratch");
  mkdirSync(writer);
  mkdirSync(scratch);
  const git = (args: string[], stdin?: Buffer) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: writer, env: GIT_ENV, ...(stdin ? { stdin } : {}) });
    if (result.exitCode) throw new Error("fixture Git failed");
    return result.stdout;
  };
  const ref = (name: string) => git(["rev-parse", name]).toString().trim();
  const pack = () => git(["pack-objects", "--stdout", "--revs"], Buffer.from("HEAD\n"));
  const commit = (text: string) => {
    writeFileSync(join(writer, "greeting"), text);
    git(["add", "greeting"]);
    git(["commit", "-m", "Change greeting"]);
  };
  git(["init", "-b", "main"]);
  commit("Hello");
  const pinned = structuredClone(approval);
  pinned.expectation = { ...expectation, botId: bound.botId, expiresMs: tlsDeadline, timeoutSec: 87000 };
  pinned.assignment.project = project;
  pinned.assignment.base = ref("HEAD");
  pinned.assignment.baseTree = ref("HEAD^{tree}");
  const witnesses: BenchWitness[] = [];
  const reviewHashes: unknown[] = [];
  const reviewerDone = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const accepted = new Map<string, string>();
  let running = false;
  let trial: Awaited<ReturnType<typeof startPrivateTrial>>;
  cleanup.push(async () => { if (trial && trial.status() !== "closed") { trial.cancel(); await trial.retire(); } home.done(); });
  const links = loopback();
  cleanup.push(links.close);
  const certificatesForTrial = certificates(tlsDeadline);
  const { guest, observer } = certificatesForTrial;
  const { ca } = guest.observation;
  const observation = Bun.serve({ hostname: "127.0.0.1", port: links.observer,
    tls: { ...observer, ca, requestCert: true, rejectUnauthorized: true },
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/bench/v1/observe") return new Response(null, { status: 403 });
      return Response.json({ ...await observe(await request.json() as Observation, request.signal), state: running ? "running" : "starting" });
    },
  });
  cleanup.push(async () => { await observation.stop(true); });
  const owner = await serveBenchScopeTLS(certificatesForTrial.owner, async identity => {
    const options = await witnessOptions(home.dir, { ...certificate, identity, rootPack: pack() }, {
      scratch, signal: new AbortController().signal, verify: async assigned => sameIdentity(assigned, identity),
      witness: async (_, key) => witnesses.filter(turn => "dispatchId" in key ? turn.dispatchId === key.dispatchId :
        turn.event === "reviewSubmitted" && turn.callId === key.callId),
      record: async row => {
        if (row.event === "reviewAccepted") reviewHashes.push(row.argsSha256);
        return true;
      }, reviewFile: async () => undefined,
    }, {
      originalPrompt: pinned.originalPrompt, delivered: id => accepted.get(id)!,
      grade: number => ({ passed: number === 2, failedGates: number === 1 ? ["hidden"] : [], blockers: [] }),
    });
    options.reconcile = async (id, checks) => {
      if (!witnesses.some(turn => turn.dispatchId === id && turn.writer)) await reviewerDone.get(id)!.promise;
      expect(checks.map(check => check.reason)).toEqual(["fresh", "handoff"]);
      return true;
    };
    trial = await startPrivateTrial(options);
    return trial.scoped;
  });
  cleanup.push(owner.close);
  const controller = startGuest({ ...guest, approval: pinned, bootstrap });
  cleanup.push(async () => { controller.cancel(); await controller.stopped; });
  const host = new URL(guest.trial.origin).host;
  const address = `127.0.0.1:${guest.listen.port}`;
  const post = (name: string, value: object, bearer: string, signal?: AbortSignal) => fetch(`https://${address}/bench/v1/${name}`, {
    method: "POST", body: JSON.stringify(value), headers: { host, authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    tls: { ca }, signal, proxy: false, keepalive: false, redirect: "error", timeout: false,
  });
  const receipt = await post("enroll", { ...enrollment, project,
    target: { expectation: pinned.expectation, binding: bound, deadlineMs: tlsDeadline } }, bootstrap);
  expect(receipt.status).toBe(200);
  const { ticket, controlToken } = await receipt.json() as Grant;
  const socket = () => new WebSocket(`wss://${address}/node/link`, { tls: { ca }, headers: { host } });
  const joining = new FakeNode(socket(), { machineId, enrollToken: ticket });
  await joining.tag("welcome");
  joining.close();
  await joining.closed;
  const control = (op: string, request = {}, extra = {}, signal?: AbortSignal) => post("control", { op, request, requestId: crypto.randomUUID(),
    binding: bound, deadlineMs: tlsDeadline, trialId: enrollment.trialId, ...extra }, controlToken, signal);
  const stageId = crypto.randomUUID();
  const staged = await control("stage", {}, { requestId: stageId });
  expect(staged.status).toBe(200);
  expect(await reply(staged)).toMatchObject({ enrolled: true, base: pinned.assignment.base, lease: null });
  running = true;
  return { control, stageId, controller, owner, trial: trial!, witnesses, accepted, reviewerDone, reviewHashes,
    commit, git, ref, pack, pinned, machineId, socket, key: joining.key, writer };
}

function sameIdentity(actual: PrivateAssignment, expected: PrivateAssignment) {
  return privateHash(actual) === privateHash(expected);
}

test("a consumed callback UUID cannot dispatch after a real signed join and stage", async () => {
  const { control, stageId, controller } = await connected();
  expect(await control("dispatch", {}, { requestId: stageId }).then(response => response.status, () => "closed")).toBeOneOf([403, "closed"]);
  expect(await controller.stopped).toBeFalse();
});

test("HTTPS accepts the full 32 MiB base64 envelope before the phase gate refuses an early publish", async () => {
  const { control, trial, controller } = await connected();
  const pack = encodePack(Buffer.alloc(32 << 20, 42));
  const { supervisor } = trial.scoped;
  const acknowledge = supervisor.acknowledge;
  let intent: unknown;
  supervisor.acknowledge = row => {
    if (row.event === "callbackIntent") intent = row.data;
    return acknowledge(row);
  };
  await control("revision", { op: "publish" }, { pack, proof: {} }).catch(() => undefined);
  expect(intent).toMatchObject({ op: "revision", packSha256: pack.sha256 });
  expect(await controller.stopped).toBeFalse();
}, 15000);

async function dispatched(...bot: Parameters<typeof connected>) {
  const connection = await connected(...bot);
  const { machineId, socket, key, control } = connection;
  const node = new FakeNode(socket(), { machineId, key, capabilities: [CAP_EXACT_REVIEW] });
  await node.tag("welcome");
  const dispatching = control("dispatch");
  const upsert = await node.next(frame => frame.t === "session_call" && (frame.call as { op: string }).op === "project_upsert");
  node.send({ t: "session_reply", id: upsert.id, result: { ok: { kind: "done" } } });
  expect((await dispatching).status).toBe(200);
  return { ...connection, node };
}

test("a hosted bot's trial joins, stages and launches its writer as bench-runner", async () => {
  const { node } = await dispatched({ machineId: BENCH_MACHINE_ID, projectId: "bench-only" }, ["hosted", "bench-only"]);
  const { call } = await node.next(frame => frame.t === "session_call" && (frame.call as { op: string }).op === "launch");
  expect(call).toMatchObject({ projectId: "bench-only", prompt: expect.stringContaining(approval.originalPrompt) });
});

test("only the bench-runner machine id may stand in for a hosted bot, and only in bench-only", () => {
  const assigned = (machineId: string, bot: string[], projectId = "bench-only") =>
    ({ ...assignment, project: { machineId, projectId }, binding: { ...binding, botId: JSON.stringify(bot) } });
  for (const [machineId, bot] of [["devbox", "devbox"], ["bench-runner", "bench-runner"], ["bench-runner", "hosted"]] as const) {
    expect(() => assertPrivateAssignment(assigned(machineId, [bot, "bench-only"]))).not.toThrow();
    expect(() => assertPrivateAssignment(assigned(machineId, [bot, "other"]))).toThrow();
  }
  for (const [machineId, bot] of [["devbox", "hosted"], ["bench-runner-2", "hosted"], ["bench-runner", "devbox"], ["hosted", "bench-runner"]] as const) {
    expect(() => assertPrivateAssignment(assigned(machineId, [bot, "bench-only"]))).toThrow();
  }
  expect(() => assertPrivateAssignment(assigned("bench-runner", ["hosted", "storefront"], "storefront"))).toThrow();
});

test("bridge disconnect fences a running trial and closes the signed WSS link", async () => {
  const { controller, node, owner, trial } = await dispatched();
  owner.close();
  await node.closed;
  expect(await controller.stopped).toBeFalse();
  expect(trial.status()).toBe("held");
});

test("driver wait survives the default HTTP idle timeout; client cancellation fences the owner", async () => {
  const { control, controller, trial } = await dispatched();
  const signal = AbortSignal.timeout(12000);
  const cancelled = new Promise(resolve => trial.scoped.supervisor.signal.addEventListener("abort", resolve));
  await expect(control("wait", {}, {}, signal)).rejects.toThrow();
  expect(signal.aborted).toBeTrue();
  await cancelled;
  expect(await controller.stopped).toBeFalse();
  expect(trial.status()).toBe("held");
}, 25000);

test("dispatch and wait span an actual blocker, same-PR fix, grade repair and second landing", async () => {
  const { node, control, commit, git, ref, pack, witnesses, accepted, reviewerDone, reviewHashes, pinned, controller, trial, writer: root } = await dispatched();
  const expectedHashes: string[] = [];
  const waiting = control("wait");
  const sessions = new Set<string>();
  let base = pinned.assignment.base;
  let lease: string | null = null;
  let prior: SessionRow | undefined;
  git(["checkout", "--detach", base]);
  for (const [index, writer] of [true, false, true, false, true, false].entries()) {
    const frame = await node.next(frame => frame.t === "session_call" && (frame.call as { op: string }).op === "launch" &&
      !sessions.has((frame.call as SessionLaunch).sessionId));
    const launch = frame.call as SessionLaunch;
    const { task, projectId, sessionId, runId, model, effort, prompt, title } = launch;
    sessions.add(sessionId);
    expect(!!launch.exactReview).toBe(!writer);
    if (index === 2) {
      expect(prompt).toContain("Missing punctuation");
      expect(launch.benchAdvance?.head).toBe(lease!);
    }
    if (index === 4) {
      expect(prompt).toBe(`${pinned.originalPrompt}\nRepair this submission. Failed gates: hidden\n`);
      const advance = launch.benchAdvance!;
      expect(advance.published).toBe(lease!);
      base = advance.head;
    }
    if (writer && prior) {
      await advanceCheckout(root, prior, launch);
      expect(ref("refs/heads/main")).toBe(base);
      expect(ref(`refs/heads/${pinned.assignment.branch}`)).toBe(launch.benchAdvance!.head);
    }
    if (index === 4) {
      git(["checkout", "--detach", base]);
    }
    const { taskId, attempt } = task!;
    const head = ref("HEAD");
    const treeDigest = sha256(git(["ls-tree", "-rz", head]));
    const generation = crypto.randomUUID();
    const dispatchId = crypto.randomUUID();
    const common = { trialId: enrollment.trialId, repoId: pinned.repoId, projectId, sessionId, taskId, attempt, runId, generation, head };
    const path = `/home/fleetd-bench/.bench-vm-node/worktrees/${projectId}/${sessionId}`;
    const checkout = { path, parentTaskId: null };
    const turn = { ...common, dispatchId, alias: null, role: "worker", writer, review: !writer, treeDigest };
    const uid = pinned.sessionUids[index];
    if (!writer) reviewerDone.set(dispatchId, Promise.withResolvers<void>());
    const work = { ...turn, ...checkout, gitlinksUnchanged: true, uid, workPath: `/usr/lib/fleetd-bench/sessions/${uid}/work` };
    for (const reason of ["fresh", "handoff"]) {
      const verified = await control("verify", { ...common, ...checkout, reason });
      expect(verified.status).toBe(200);
      expect(await reply(verified)).toMatchObject({ head, treeDigest });
    }
    const stage = await control("revision", { ...work, op: "stage" });
    expect(stage.status).toBe(200);
    const result = await reply(stage);
    expect(result.branch).toBe(writer ? pinned.assignment.branch : null);
    const pin = { argsSha256: sha256("args"), configSha256: sha256("config"), nodeConfigSha256: sha256("node"), listenerPort: 1024 };
    const inputSha256 = privateHash([{ type: "text", text: prompt, text_elements: [] }]);
    for (const intent of [{ op: "launchIntent", ...pin }, { op: "sendIntent", inputSha256 }]) {
      const ack = await control("revision", { ...turn, ...checkout, ...intent });
      expect(ack.status).toBe(200);
      expect(await reply(ack)).toEqual({ ok: true, dispatchId, ...intent });
    }
    const at = new Date().toISOString();
    accepted.set(dispatchId, prompt);
    const summary = { sessionId, projectId, title, model, effort, worktreePath: path, status: "running", activeRunId: runId,
      latestRun: { id: runId, status: "running" }, createdAt: at, updatedAt: at };
    node.send({ t: "session_reply", id: frame.id, result: { ok: { kind: "launched", summary } } });
    const witness = { ...turn, ...pin, profile: pinned.assignment.profile, binding, inputSha256, requestId: 3,
      threadId: crypto.randomUUID(), turnId: crypto.randomUUID() };
    if (writer) {
      const branch = pinned.assignment.branch;
      const cwd = join(root, "..", sessionId);
      await ensure(root, cwd, branch, head);
      prior = { summary: { sessionId, projectId, title: title!, status: "idle", model: model!, effort: effort!,
        runtimeMode: launch.runtimeMode, createdAt: at, updatedAt: at }, local: { branch, cwd, workspaceRoot: root,
        addDirs: [], configDir: root, started: true, bench: { generation, task } } };
      witnesses.push({ ...witness, writer: true, review: false, event: "turnCompleted", status: "completed" });
      commit(index === 0 ? "Hello reader" : index === 2 ? "Hello reader." : "Hello, reader!");
      const raw = git(["cat-file", "commit", "HEAD"]);
      const seal = { taskId, attempt, sessionId, runId, alias: null, generation, dispatch: dispatchId,
        revision: index === 2 ? 2 : 1, previous: index === 2 ? head : null,
        checks: "not-configured", head: ref("HEAD"), tree: ref("HEAD^{tree}"), treeDigest: sha256(git(["ls-tree", "-rz", "HEAD"])),
        metadataSha256: sha256(raw.subarray(raw.indexOf("author "))) };
      const bytes = pack();
      const published = await control("revision", { ...work, op: "publish", configSha256: pin.configSha256, listenerPort: pin.listenerPort,
        pid: 123, start: "1", leaf: dispatchId, mountNsIno: "2", pidNsIno: "3", netnsIno: "4", checkoutIno: "5", entrypointSha256: sha256("exec") },
      { proof: { base, branch: pinned.assignment.branch, parent: head, lease, seal },
        pack: { size: bytes.length, data: bytes.toString("base64"), sha256: sha256(bytes) } });
      expect(published.status).toBe(200);
      lease = seal.head;
    } else {
      const callId = `cli-42-${crypto.randomUUID()}`;
      witnesses.push({ ...witness, writer: false, review: true, event: "reviewSubmitted", callId });
      const findings = index === 1 ? [{ severity: "blocking", path: "greeting", line: 1, endLine: null, outOfScope: false,
        claim: "Missing punctuation", evidence: "Greeting lacks a period" }] : [];
      const resolved = index === 3 ? [{ id: "M1", status: "fixed", why: "Added the period." }] : [];
      const args = { summary: "Checked the new greeting in the assigned local checkout.", findings, resolved };
      expectedHashes.push(sha256(jcs(args)));
      node.send({ t: "lead_call", id: callId, callId, threadId: sessionId, cwd: path,
        call: { op: "review_verdict", ...args } });
      expect(await node.next(frame => frame.t === "lead_result" && frame.id === callId)).toHaveProperty("result");
      reviewerDone.get(dispatchId)!.resolve();
    }
  }
  expect(await reply(await waiting)).toEqual({ finished: true });
  expect(reviewHashes).toEqual(expectedHashes);
  expect(await controller.stopped).toBeTrue();
  await expect(control("dispatch")).rejects.toThrow();
  const { signal } = trial.scoped.supervisor;
  if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
  expect(trial.status()).toBe("closed");
}, 20000);
