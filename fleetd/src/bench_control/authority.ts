import { createPrivateKey, randomBytes, timingSafeEqual, X509Certificate } from "node:crypto";
import { request } from "node:https";
import { BlockList, isIPv4 } from "node:net";
import { isDeepStrictEqual as same } from "node:util";
import { assertPrivateAssignment, privateHash, type PrivateAssignment, type PrivatePublisher } from "../bench_git/index.ts";
import { check, digest, sha256 } from "../bench_git/contract.ts";
import type { CheckoutCheck } from "../bench_witness/index.ts";
import type { Hub } from "../hub/api/hub.ts";
import { ENROLL_PREFIX, secret } from "../hub/auth/node_rules.ts";
import type { BenchSupervisor } from "../hub/train/bench.ts";
import { Mutex } from "../hub/train/mutex.ts";
import type { Change } from "../shared/contracts.ts";

export type Enrollment = Pick<PrivateAssignment, "trialId" | "project"> & {
  repoId: string;
  target: Pick<PrivateAssignment, "binding" | "deadlineMs"> & { expectation: Record<string, unknown> };
};
export type Observation = Enrollment & { nonce: string; identitySha256: string };
type Receipt = Observation & { state: "starting" | "running"; observedAtMs: number; expiresMs: number; seq: number; digest: string | null };
export type Observer = (observation: Observation, signal: AbortSignal) => Promise<Receipt>;
export type Supervisor = Required<Omit<BenchSupervisor, "scratch">> & {
  acknowledge(row: Record<string, unknown>): Promise<string>;
  reconcile(dispatchId: string, checks: CheckoutCheck[]): Promise<true>;
  canRepair(change: Change): Promise<boolean>;
  requestRetirement(change: Change): Promise<true>;
  cancel(): void;
};
export type Scope = { publisher: PrivatePublisher; supervisor: Supervisor };
export type Approval = {
  assignment: Omit<PrivateAssignment, "binding" | "deadlineMs">;
  repoId: string; expectation: Record<string, unknown>; originalPrompt: string; sessionUids: number[];
};
export type ObservationTLS = { address: string; ca: string; caSha256: string; cert: string; key: string; clientSha256: string };

const observerName = "observe.qa.bench.invalid";
const privateLinks = new BlockList();
privateLinks.addSubnet("10.0.0.0", 8);
privateLinks.addSubnet("172.16.0.0", 12);
privateLinks.addSubnet("192.168.0.0", 16);
export function privateObserver({ address, ca, caSha256, cert, key, clientSha256 }: ObservationTLS): Observer {
  const root = new X509Certificate(ca);
  const client = new X509Certificate(cert);
  check(isIPv4(address) && privateLinks.check(address) &&
    root.ca && !client.ca && sha256(root.raw) === caSha256 && sha256(client.raw) === clientSha256 &&
    client.checkPrivateKey(createPrivateKey(key)) && client.verify(root.publicKey));
  return (observation, signal) => new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(observation));
    const refuse = () => reject(new Error("Missing trial observation"));
    const call = request({ host: address, servername: observerName, port: 8443, method: "POST", path: "/bench/v1/observe",
      agent: false, ca: root.toString(), cert, key, rejectUnauthorized: true, signal,
      checkServerIdentity: (_, peer) => new X509Certificate(peer.raw).checkHost(observerName, { subject: "never", wildcards: false }) === observerName ?
        undefined : new Error("Unverified observation peer"),
      headers: { Host: `${observerName}:8443`, "Content-Type": "application/json", "Content-Length": body.length },
    }, response => {
      const bytes: Buffer[] = [];
      let size = 0;
      response.on("error", refuse).on("aborted", refuse).on("data", chunk => {
        size += chunk.length;
        if (size > 65536) { response.destroy(); refuse(); }
        else bytes.push(chunk);
      }).on("end", () => {
        try {
          check(response.statusCode === 200 && !response.headers["content-encoding"] && size <= 65536);
          resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes))));
        } catch { refuse(); }
      });
    });
    call.on("error", refuse).end(body);
  });
}

export function assignment(approval: Approval, enrollment: Enrollment) {
  const { expectation, repoId } = approval;
  const { target } = enrollment;
  const { binding, deadlineMs } = target;
  const identity = { ...approval.assignment, binding, deadlineMs };
  assertPrivateAssignment(identity);
  check(same(enrollment, { target: { expectation, binding, deadlineMs }, trialId: identity.trialId, project: identity.project, repoId }) &&
    expectation.profile === identity.profile && ["workspaceId", "botId", "attemptRef", "manifestSha256"].every(field =>
      expectation[field] === Reflect.get(binding, field)) && typeof expectation.expiresMs === "number" && deadlineMs <= expectation.expiresMs &&
    Number.isSafeInteger(expectation.timeoutSec) && deadlineMs - Number(expectation.timeoutSec) * 1000 <= Date.now());
  return identity;
}

export const token = () => randomBytes(32).toString("base64url");
export function authentic(request: Request, hashed?: string) {
  const bearer = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{32,256})$/)?.[1];
  return !!hashed && !!bearer && timingSafeEqual(Buffer.from(sha256(bearer)), Buffer.from(hashed));
}

export class Authority {
  private readonly serial = new Mutex();
  private receipt?: Receipt;
  private expiry?: Timer;
  private renewal?: Timer;
  issued?: string;
  readonly identitySha256: string;
  constructor(private hub: Hub, readonly enrollment: Enrollment, readonly scope: Scope, private observe: Observer,
    private stop: () => void) {
    this.identitySha256 = privateHash(scope.publisher.identity);
    scope.supervisor.signal.addEventListener("abort", stop, { once: true });
    hub.shutdown.signal.addEventListener("abort", () => this.clear(), { once: true });
  }

  clear() { clearTimeout(this.expiry); clearTimeout(this.renewal); }

  live() {
    check(!this.hub.shutdown.signal.aborted && !this.scope.supervisor.signal.aborted &&
      this.hub.clock.now() < (this.receipt?.expiresMs ?? this.enrollment.target.deadlineMs));
  }

  async record(event: string, data: object) {
    this.live();
    const row = { identitySha256: this.identitySha256, event, data, atMs: this.hub.clock.now() };
    const hash = privateHash(row);
    check(await this.scope.supervisor.acknowledge(structuredClone(row)) === hash);
    this.live();
    return hash;
  }

  refresh() {
    return this.serial.run(async () => {
      this.live();
      const query = { ...this.enrollment, identitySha256: this.identitySha256, nonce: token() };
      const start = this.hub.clock.now();
      const receipt = await this.observe(structuredClone(query), this.hub.shutdown.signal);
      this.live();
      const { state, observedAtMs, expiresMs, seq, digest: tip, ...echo } = receipt;
      const now = this.hub.clock.now();
      const previous = this.receipt;
      check(same(echo, query) && [observedAtMs, expiresMs, seq].every(Number.isSafeInteger) && start <= observedAtMs && observedAtMs <= now &&
        now < expiresMs && expiresMs <= Math.min(observedAtMs + 60000, query.target.deadlineMs) &&
        (state === "running" || state === "starting" && previous?.state !== "running") &&
        (previous || state === "starting" && seq === 0) && seq >= (previous?.seq ?? 0) && seq <= 4096 &&
        (seq === 0 ? tip === null : typeof tip === "string" && digest(tip)) && (previous?.seq !== seq || previous.digest === tip));
      await this.record("observation", receipt);
      check(this.hub.clock.now() < expiresMs);
      this.receipt = receipt;
      this.clear();
      const remaining = expiresMs - this.hub.clock.now();
      this.expiry = setTimeout(this.stop, remaining);
      if (expiresMs < query.target.deadlineMs) this.renewal = setTimeout(() => void this.refresh().catch(this.stop), remaining / 2);
      return state;
    });
  }

  async issue() {
    check(await this.refresh() === "starting" && await this.scope.supervisor.verify(this.scope.publisher.identity));
    const intent = await this.record("enrollmentIntent", this.enrollment);
    const { machineId } = this.enrollment.project;
    const ticket = secret(ENROLL_PREFIX);
    const controlToken = token();
    const expiresMs = Math.min(this.enrollment.target.deadlineMs, this.hub.clock.now() + 60000);
    this.hub.db.conn.query("INSERT INTO enroll_tokens(hash, machine_id, expires_ms) VALUES (?, ?, ?)").run(sha256(ticket), machineId, expiresMs);
    this.issued = await this.record("enrollmentIssued", { intent, expiresMs });
    check(this.hub.clock.now() < expiresMs);
    return { ticket, controlToken, expiresMs };
  }
}
