import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { check, exact, privateHash, sha256, type PrivateAssignment } from "../bench_git/contract.ts";
import { Hub, type Listen } from "../hub/api/hub.ts";
import type { SocketData } from "../hub/http/route.ts";
import { link, type Linked } from "../hub/link/index.ts";
import { HubDb } from "../hub/store/db.ts";
import { installPrivateBenchTrain } from "../hub/train/bench_private.ts";
import { systemClock } from "../shared/clock.ts";
import type { Change } from "../shared/contracts.ts";
import { assignment, authentic, Authority, privateObserver, type Approval, type Enrollment, type ObservationTLS,
  type Observer, type Scope } from "./authority.ts";
import { snapshot, uuid, type Callback } from "./gate.ts";
import { Scheduler } from "./scheduler.ts";

type Open = (identity: PrivateAssignment, signal: AbortSignal) => Promise<Scope>;
type Config = {
  home: string; origin: string; listen: Listen; tls: { cert: string; key: string };
  approval: Approval; bootstrap: string; observation: ObservationTLS; open: Open;
};
type RequestBody = Callback & Pick<PrivateAssignment, "binding" | "deadlineMs" | "trialId"> & { requestId: string; op: string };
type Phase = "new" | "opening" | "ticket" | "joined" | "staged" | "running" | "fenced" | "closed";
const max = 43 << 20;
const denied = () => new Response(null, { status: 403 });
const response = (data: object) => Response.json(data, { headers: { "Cache-Control": "no-store", Connection: "close" } });

async function body(request: Request) {
  const headers = request.headers;
  check(headers.get("content-type") === "application/json" && !headers.has("content-encoding") && !headers.has("transfer-encoding"));
  const size = Number(headers.get("content-length"));
  check(Number.isSafeInteger(size) && size > 0 && size <= max);
  const bytes = await request.bytes();
  check(bytes.length === size);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed = JSON.parse(text);
  check(JSON.stringify(parsed) === text);
  const data = parsed?.pack?.data;
  check(size - (typeof data === "string" ? data.length : 0) <= 65536);
  return parsed;
}

export class Controller {
  private phase: Phase = "new";
  private authority?: Authority;
  private control?: string;
  private readonly bootstrap: string;
  private scheduler?: Scheduler;
  private nodeKey?: string;
  private runLink?: number;
  private joined = Promise.withResolvers<void>();
  private linked = Promise.withResolvers<void>();
  private done = Promise.withResolvers<Change | undefined>();
  private wait = false;
  private released?: Change;
  private busy = false;
  private deadline: Timer;
  private scratch: string;

  constructor(private hub: Hub, private approval: Approval, bootstrap: string, private open: Open, private observe: Observer) {
    check(/^[A-Za-z0-9_-]{32,256}$/.test(bootstrap) && approval.originalPrompt.trim() && approval.repoId.trim() &&
      approval.sessionUids.length >= 2 && new Set(approval.sessionUids).size === approval.sessionUids.length &&
      approval.sessionUids.every(uid => Number.isSafeInteger(uid) && uid > 0));
    const expires = approval.expectation.expiresMs;
    check(typeof expires === "number" && Number.isSafeInteger(expires) && expires > hub.clock.now());
    this.bootstrap = sha256(bootstrap);
    this.scratch = join(hub.config.home, "scratch");
    mkdirSync(this.scratch, { mode: 0o700 });
    hub.db.conn.exec("PRAGMA synchronous=FULL; CREATE TABLE bench_consumed (id TEXT PRIMARY KEY) STRICT");
    this.deadline = setTimeout(this.cancel, Math.min(2147483647, expires - hub.clock.now()));
    const node = link(hub);
    node.onLinked(connection => void this.connected(connection).catch(this.cancel));
    node.onUnlinked((_, id) => { if (id === this.runLink && this.phase !== "closed") this.cancel(); });
  }

  private consume = (id: string) => {
    this.hub.db.conn.query("INSERT INTO bench_consumed(id) VALUES (?)").run(id);
  };

  private close() {
    this.phase = "closed";
    this.control = undefined;
    clearTimeout(this.deadline);
    this.authority?.clear();
    this.hub.db.conn.exec("DELETE FROM enroll_tokens; DELETE FROM node_keys");
    this.hub.shutdown.abort();
    this.joined.resolve();
    this.linked.resolve();
    this.scheduler?.gate?.finished.resolve();
    this.done.resolve(undefined);
    void link(this.hub).stop(0);
  }

  get successful() { return this.released !== undefined; }

  cancel = () => {
    if (this.phase === "closed") return;
    this.close();
    this.authority?.scope.supervisor.cancel?.();
  };

  private async connected({ machineId, linkId, hello }: Linked) {
    const authority = this.authority!;
    authority.live();
    check(machineId === authority.enrollment.project.machineId && hello.pubKey === this.hub.auth.nodes.nodePubKey(machineId));
    if (hello.enrollToken) {
      check(this.phase === "ticket" && !this.nodeKey && authority.issued);
      this.nodeKey = hello.pubKey;
      await authority.record("nodeEnrolled", { issued: authority.issued, machineId, pubKey: hello.pubKey });
      this.phase = "joined";
      this.joined.resolve();
    } else {
      check(this.phase === "staged" && hello.pubKey === this.nodeKey && !this.runLink);
      this.runLink = linkId;
      await authority.record("nodeLinked", { machineId, pubKey: hello.pubKey, linkId });
      this.linked.resolve();
    }
  }

  canLink() {
    if (!this.authority || !(this.phase === "ticket" || this.phase === "staged" && !this.runLink)) return false;
    this.authority.live();
    return true;
  }

  private async enroll(enrollment: Enrollment) {
    const identity = assignment(this.approval, enrollment);
    const remaining = identity.deadlineMs - this.hub.clock.now();
    check(remaining > 0 && remaining < 2147483647);
    this.consume("bootstrap");
    clearTimeout(this.deadline);
    this.deadline = setTimeout(this.cancel, remaining);
    const scope = await this.open(structuredClone(identity), this.hub.shutdown.signal);
    if (this.hub.shutdown.signal.aborted) { scope.supervisor.cancel(); throw new Error("Expired trial"); }
    this.authority = new Authority(this.hub, enrollment, scope, this.observe, this.cancel);
    check(same(scope.publisher.identity, identity) && [scope.publisher.snapshot, scope.publisher.fetch, scope.publisher.write,
      scope.supervisor.acknowledge, scope.supervisor.verify, scope.supervisor.witness, scope.supervisor.record, scope.supervisor.reviewFile,
      scope.supervisor.reconcile, scope.supervisor.canRepair, scope.supervisor.nextSubmission, scope.supervisor.requestRetirement,
      scope.supervisor.cancel].every(method => typeof method === "function"));
    const grant = await this.authority.issue();
    this.control = sha256(grant.controlToken);
    this.phase = "ticket";
    return response({ ...enrollment, ...grant });
  }

  private async execute(op: string, callback: Callback) {
    const authority = this.authority!;
    const { publisher, supervisor } = authority.scope;
    if (op === "stage") {
      check((this.phase === "ticket" || this.phase === "joined") && this.nodeKey && same(callback.request, {}));
      await this.joined.promise;
      authority.live();
      const { identity } = publisher;
      const bench = await installPrivateBenchTrain(this.hub, identity, {
        scratch: this.scratch, signal: supervisor.signal,
        verify: (assignment, seal) => supervisor.verify(assignment, seal),
        witness: (assignment, key) => supervisor.witness(assignment, key),
        record: row => supervisor.record(row), reviewFile: (head, path) => supervisor.reviewFile(head, path),
        nextSubmission: change => supervisor.nextSubmission(change),
      }, publisher);
      const { result, pack } = await snapshot(authority, this.scratch, bench.live(), identity.base, true);
      check(result.base === identity.base && result.lease === null);
      this.scheduler = new Scheduler(this.hub, this.approval, authority, bench, this.consume);
      this.phase = "staged";
      return { result: { ...result, enrolled: true }, pack };
    }
    if (op === "dispatch") {
      check(this.phase === "staged" && this.scheduler && same(callback.request, {}));
      await this.linked.promise;
      authority.live();
      check(link(this.hub).linkId(publisher.identity.project.machineId) === this.runLink);
      await this.scheduler.dispatch();
      this.phase = "running";
      return { result: { dispatched: true } };
    }
    check(this.phase === "running" && this.scheduler?.gate);
    return this.scheduler.gate.handle(op, callback);
  }

  private async controlRequest(input: RequestBody) {
    const { op, requestId, trialId, binding, deadlineMs, ...callback } = input;
    const authority = this.authority!;
    const { target } = authority.enrollment;
    check(uuid(requestId) && trialId === authority.enrollment.trialId && deadlineMs === target.deadlineMs && same(binding, target.binding));
    exact(callback, op === "revision" && callback.request?.op === "publish" ? "request pack proof" : "request");
    this.consume(requestId);
    const echo = { op, requestId, trialId, binding, deadlineMs };
    if (op === "wait") {
      check(!this.wait && ["running", "fenced"].includes(this.phase) && same(callback.request, {}));
      this.wait = true;
      const change = await this.done.promise;
      check(change);
      await authority.refresh();
      await authority.record("driverRelease", { requestId, changeSha256: privateHash(change) });
      this.released = change;
      this.close();
      return response({ ...echo, result: { finished: true } });
    }
    check(!this.busy);
    this.busy = true;
    try {
      const state = await authority.refresh();
      check(op === "stage" || state === "running");
      const intent = await authority.record("callbackIntent", { op, requestId, requestSha256: privateHash(callback.request),
        ...(callback.proof ? { proofSha256: privateHash(callback.proof), packSha256: callback.pack?.sha256 } : {}) });
      const output = await this.execute(op, callback);
      await authority.record("callbackResult", { intent, resultSha256: privateHash(output.result),
        ...("pack" in output && output.pack ? { packSha256: output.pack.sha256 } : {}) });
      if (op === "revision") this.scheduler!.gate!.acknowledged();
      if (op === "dispatch") {
        void this.scheduler!.run().then(change => {
          authority.live();
          this.phase = "fenced";
          this.done.resolve(change);
        }).catch(this.cancel);
      }
      return response({ ...echo, ...output });
    } finally { this.busy = false; }
  }

  async request(request: Request, path: string) {
    if (this.phase === "closed" || request.method !== "POST") return denied();
    const enrolling = path === "/bench/v1/enroll";
    if (enrolling ? this.phase !== "new" || !authentic(request, this.bootstrap) :
      path !== "/bench/v1/control" || !authentic(request, this.control)) return denied();
    if (enrolling) this.phase = "opening";
    request.signal.addEventListener("abort", this.cancel, { once: true });
    try {
      request.signal.throwIfAborted();
      const input = await body(request);
      return enrolling ? await this.enroll(input) : await this.controlRequest(input);
    } catch {
      this.cancel();
      return denied();
    } finally { request.signal.removeEventListener("abort", this.cancel); }
  }

  async retired() {
    if (!this.released || !this.authority || this.authority.scope.supervisor.signal.aborted) return;
    const owner = this.authority.scope.supervisor;
    try { check(await owner.requestRetirement(this.released) === true); }
    catch { owner.cancel(); }
  }
}

export function serveBenchControl(config: Config) {
  const { home, origin, listen, tls } = config;
  check(isAbsolute(home) && new URL(origin).origin === origin && origin.startsWith("https://"));
  const observe = privateObserver(config.observation);
  mkdirSync(home, { mode: 0o700 });
  const hub = new Hub({ home, listen, url: origin }, HubDb.open(home), systemClock);
  const controller = new Controller(hub, structuredClone(config.approval), config.bootstrap, config.open, observe);
  const socket = link(hub).socket;
  const server = Bun.serve<SocketData>({
    hostname: listen.host, port: listen.port, tls, development: false, maxRequestBodySize: max, idleTimeout: 0,
    fetch(request, server) {
      const url = new URL(request.url);
      if (url.origin !== origin || url.search) return denied();
      if (request.method === "GET" && url.pathname === "/node/link" && controller.canLink() &&
        server.upgrade(request, { data: { handler: socket, state: undefined } })) return;
      return controller.request(request, url.pathname);
    },
    error: denied,
    websocket: { open: ws => socket.open?.(ws), message: (ws, data) => socket.message(ws, data),
      close: (ws, code, reason) => socket.close?.(ws, code, reason) },
  });
  const stopped = new Promise<void>(resolve => hub.shutdown.signal.addEventListener("abort", () => {
    void server.stop(!controller.successful).then(async () => {
      hub.db.close();
      await controller.retired();
      resolve();
    });
  }, { once: true }));
  return { stopped, cancel: controller.cancel };
}
