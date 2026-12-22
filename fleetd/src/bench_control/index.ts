import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { check, exact, privateHash, sha256, type PrivateAssignment } from "../bench_git/contract.ts";
import { Hub, type Listen } from "../hub/api/hub.ts";
import { HOSTED_ID } from "../hub/hosted_gone/rules.ts";
import type { SocketData } from "../hub/http/route.ts";
import { CLOSE, link, NOT_ENROLLED, type Linked } from "../hub/link/index.ts";
import { HubDb } from "../hub/store/db.ts";
import { installPrivateBenchTrain } from "../hub/train/bench_private.ts";
import { systemClock } from "../shared/clock.ts";
import type { Change } from "../shared/contracts.ts";
import { assignment, authentic, Authority, clockSkewMs, privateObserver, type Approval, type Enrollment, type ObservationTLS,
  type Observer } from "./authority.ts";
import { Ended, Refused, snapshot, uuid, type Callback } from "./gate.ts";
import { checking, Refusal } from "./refusal.ts";
import { Scheduler } from "./scheduler.ts";
import { assertScope, type Open } from "./scope.ts";

type Config = {
  home: string; origin: string; listen: Listen; tls: { cert: string; key: string };
  approval: Approval; bootstrap: string; observation: ObservationTLS; open: Open;
  report?: (line: string) => void;
};
type RequestBody = Callback & Pick<PrivateAssignment, "binding" | "deadlineMs" | "trialId"> & { requestId: string; op: string };
type Phase = "new" | "opening" | "ticket" | "joined" | "staged" | "running" | "fenced" | "closed";
const max = 43 << 20;
const denied = () => new Response(null, { status: 403 });
const response = (data: object, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store", Connection: "close" } });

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

/** The hub's refusals of a node's hello a trial can meet, as fixed codes: its reasons quote what the node sent. */
function joinRefusal(code: number, reason: string) {
  if (code === CLOSE.BAD_FRAME) return "hello";
  if (code === CLOSE.PROTOCOL_MISMATCH) return "protocol";
  if (code !== CLOSE.UNAUTHORIZED) return;
  if (reason.startsWith("signature ")) return "signature";
  if (reason.startsWith(`${HOSTED_ID} `)) return "reserved_id";
  if (reason.startsWith("this code is unknown")) return "ticket_unknown";
  if (reason.startsWith("this code expired")) return "ticket_expired";
  if (/^th(is|e) code is for /.test(reason)) return "machine_mismatch";
  return reason.includes(NOT_ENROLLED) ? "no_ticket" : "other";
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
  /** An enrollment is still being answered. */
  enrolling = false;
  private deadline: Timer;
  private ticket?: Timer;
  private joinLines = 0;
  private scratch: string;

  constructor(private hub: Hub, private approval: Approval, bootstrap: string, private open: Open, private observe: Observer,
    private report: (line: string) => void = () => {}) {
    check(/^[A-Za-z0-9_-]{32,256}$/.test(bootstrap) && approval.originalPrompt.trim() && approval.repoId.trim() &&
      approval.sessionUids.length >= 2 && new Set(approval.sessionUids).size === approval.sessionUids.length &&
      approval.sessionUids.every(uid => Number.isSafeInteger(uid) && uid > 0));
    const expires = approval.expectation.expiresMs;
    check(typeof expires === "number" && Number.isSafeInteger(expires) && expires > hub.clock.now());
    this.bootstrap = sha256(bootstrap);
    this.scratch = join(hub.config.home, "scratch");
    mkdirSync(this.scratch, { mode: 0o700 });
    hub.db.conn.exec("PRAGMA synchronous=FULL; CREATE TABLE bench_consumed (id TEXT PRIMARY KEY) STRICT");
    this.deadline = setTimeout(() => this.stop("deadline"), Math.min(2147483647, expires - hub.clock.now()));
    const node = link(hub);
    node.onLinked(connection => void this.connected(connection).catch(() => this.stop("node_refused")));
    node.onUnlinked((_, id) => { if (id === this.runLink) this.stop("node_unlinked"); });
  }

  private consume = (id: string) => {
    this.hub.db.conn.query("INSERT INTO bench_consumed(id) VALUES (?)").run(id);
  };

  private close() {
    this.unused("closed");
    this.phase = "closed";
    this.control = undefined;
    clearTimeout(this.deadline);
    this.authority?.clear();
    this.hub.db.conn.exec("DELETE FROM enroll_tokens; DELETE FROM node_keys");
    this.hub.shutdown.abort();
    this.joined.resolve();
    this.linked.resolve();
    this.done.resolve(undefined);
    void link(this.hub).stop(0);
  }

  get successful() { return this.released !== undefined; }

  cancel = () => this.stop("cancelled");

  /** Ends the attempt. `code` says why in the log, once there is an attempt to end. */
  private stop(code: string) {
    if (this.phase === "closed") return;
    if (this.scheduler) this.log(`controller stopped: ${code}`);
    this.close();
    this.authority?.scope.supervisor.cancel?.();
  }

  private async connected({ machineId, linkId, hello }: Linked) {
    const authority = this.authority!;
    let step = "trial_ended";
    try {
      authority.live();
      step = "node_identity";
      check(machineId === authority.enrollment.project.machineId && hello.pubKey === this.hub.auth.nodes.nodePubKey(machineId));
      if (hello.enrollToken) {
        step = "not_open";
        check(this.phase === "ticket" && !this.nodeKey && authority.issued);
        this.nodeKey = hello.pubKey;
        step = "record_acknowledgement";
        await authority.record("nodeEnrolled", { issued: authority.issued, machineId, pubKey: hello.pubKey });
        this.phase = "joined";
        this.log("node enrolled");
        this.joined.resolve();
      }
    } catch (error) {
      if (hello.enrollToken) this.log(`node join refused: ${step}`);
      throw error;
    }
    if (!hello.enrollToken) {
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

  /** Opens the link a node dials to join or, once staged, to work. */
  dialed(addressed: boolean, upgrade: () => boolean) {
    this.join("received");
    let code = addressed ? "not_open" : "wrong_address";
    try {
      if (addressed && this.canLink()) {
        if (upgrade()) return true;
        code = "not_websocket";
      }
    } catch { code = "trial_ended"; }
    this.join(`refused: ${code}`);
    return false;
  }

  /** A link closed: journaled when the hub refused its hello. */
  hungUp(code: number, reason: string) {
    const refusal = joinRefusal(code, reason);
    if (refusal) this.join(`refused: ${refusal}`);
  }

  /** Until the node is enrolled, anyone may dial, so these lines are capped. */
  private join(event: string) {
    if (!this.nodeKey && this.joinLines++ < 100) this.log(`node join ${event}`);
  }

  private unused(why: "expired" | "closed") {
    if (this.phase === "ticket" && !this.nodeKey && this.ticket) this.log(`ticket unused: ${why}`);
    clearTimeout(this.ticket);
    this.ticket = undefined;
  }

  private log(line: string) { this.report(`${new Date(this.hub.clock.now()).toISOString()} ${line}`); }

  private refused({ code, differenceMs }: Refusal) {
    const clock = differenceMs === undefined ? undefined : { differenceMs, allowedMs: clockSkewMs };
    this.log(`enrollment refused: ${code}${clock ? ` differenceMs=${clock.differenceMs} allowedMs=${clock.allowedMs}` : ""}`);
    return response({ refused: code, ...clock }, 403);
  }

  private async enroll(enrollment: Enrollment) {
    const identity = await checking("assignment_mismatch", () => assignment(this.approval, enrollment, this.hub.clock.now()));
    const remaining = identity.deadlineMs - this.hub.clock.now();
    if (!(remaining > 0 && remaining < 2147483647)) throw new Refusal("deadline_too_close");
    await checking("already_used", () => this.consume("bootstrap"));
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.stop("deadline"), remaining);
    const authority = await checking("scope_connection", async () => {
      const scope = await this.open(structuredClone(identity), this.hub.shutdown.signal);
      if (this.hub.shutdown.signal.aborted) { scope.supervisor.cancel(); throw new Error("Expired trial"); }
      this.authority = new Authority(this.hub, enrollment, scope, this.observe, () => this.stop("scope_lost"));
      assertScope(scope, identity);
      return this.authority;
    });
    const grant = await authority.issue();
    this.control = sha256(grant.controlToken);
    this.phase = "ticket";
    this.log("enrollment issued");
    this.ticket = setTimeout(() => this.unused("expired"), grant.expiresMs - this.hub.clock.now());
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
      const output = await this.execute(op, callback).catch(async error => {
        if (error instanceof Refused) {
          this.log(`${op} refused`);
          await authority.record("callbackRefused", { intent });
        }
        throw error;
      });
      await authority.record("callbackResult", { intent, resultSha256: privateHash(output.result),
        ...("pack" in output && output.pack ? { packSha256: output.pack.sha256 } : {}) });
      if (op === "revision") this.scheduler!.gate!.acknowledged();
      if (op === "dispatch") {
        void this.scheduler!.run().then(change => {
          authority.live();
          this.phase = "fenced";
          this.done.resolve(change);
        }).catch(error => this.stop(error instanceof Ended ? error.code : "trial_failed"));
      }
      return response({ ...echo, ...output });
    } finally { this.busy = false; }
  }

  async request(request: Request, path: string) {
    if (this.phase === "closed" || request.method !== "POST") return denied();
    const enrolling = path === "/bench/v1/enroll";
    if (enrolling ? !authentic(request, this.bootstrap) :
      path !== "/bench/v1/control" || !authentic(request, this.control)) return denied();
    if (enrolling) {
      this.log("enrollment received");
      if (this.phase !== "new") return this.refused(new Refusal("already_used"));
      this.phase = "opening";
      this.enrolling = true;
    }
    const left = () => this.stop("client_disconnected");
    request.signal.addEventListener("abort", left, { once: true });
    try {
      const input = await checking("body", () => { request.signal.throwIfAborted(); return body(request); });
      if (!enrolling) return await this.controlRequest(input);
      const issued = await this.enroll(input);
      this.enrolling = false;
      return issued;
    } catch (error) {
      if (error instanceof Refused && !enrolling) return denied();
      this.stop(error instanceof Ended ? error.code : "request_refused");
      return enrolling && error instanceof Refusal ? this.refused(error) : denied();
    } finally { request.signal.removeEventListener("abort", left); }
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
  const controller = new Controller(hub, structuredClone(config.approval), config.bootstrap, config.open, observe,
    config.report);
  const socket = link(hub).socket;
  const host = new URL(origin).host;
  const server = Bun.serve<SocketData>({
    hostname: listen.host, port: listen.port, tls, development: false, maxRequestBodySize: max, idleTimeout: 0,
    fetch(request, server) {
      const addressed = request.headers.get("host") === host;
      if (request.method === "GET" && new URL(request.url).pathname === "/node/link") {
        return controller.dialed(addressed && request.url === `${origin}/node/link`,
          () => server.upgrade(request, { data: { handler: socket, state: undefined } })) ? undefined : denied();
      }
      if (!addressed) return denied();
      if (request.url === `${origin}/bench/v1/enroll`) return controller.request(request, "/bench/v1/enroll");
      if (request.url === `${origin}/bench/v1/control`) return controller.request(request, "/bench/v1/control");
      return denied();
    },
    error: denied,
    websocket: { idleTimeout: 0, open: ws => socket.open?.(ws), message: (ws, data) => socket.message(ws, data),
      close: (ws, code, reason) => { controller.hungUp(code, reason); socket.close?.(ws, code, reason); } },
  });
  const stopped = new Promise<void>(resolve => hub.shutdown.signal.addEventListener("abort", () => {
    // Closing by force would drop the connection before a refused enrollment's answer is on it.
    const answered = controller.enrolling ? Promise.race([server.stop(), Bun.sleep(1000)]) : Promise.resolve();
    void answered.then(() => server.stop(!controller.successful)).then(async () => {
      hub.db.close();
      await controller.retired();
      resolve();
    });
  }, { once: true }));
  return { stopped, cancel: controller.cancel, get successful() { return controller.successful; } };
}
