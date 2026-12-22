import { createHash } from "node:crypto";
import { HOSTED_ID } from "../hub/hosted_gone/rules.ts";
import type { BenchRevision } from "../hub/train/bench_store.ts";

export type PrivateAssignment = {
  profile: "offline-native-private-git-v1";
  trialId: string;
  binding: { workspaceId: string; botId: string; attemptRef: string; jobId: string; allocationId: string; manifestSha256: string };
  project: { machineId: string; projectId: string };
  order: string;
  deadlineMs: number;
  endpoint: string;
  serviceSha256: string;
  policySha256: string;
  repositoryId: number;
  slug: string;
  base: string;
  baseTree: string;
  snapshotTags: string[];
  branch: string;
};

export type PrivateWrite = { submission: number } & (
  | { op: "push"; branch: string; old: string | null; revision: BenchRevision; pack: Uint8Array }
  | { op: "open"; branch: string; head: string }
  | { op: "merge"; number: number; base: string; head: string; tree: string; method: "squash" }
);

export type PrivatePull = {
  submission: number; number: number; repositoryId: number; branch: string; base: string; head: string;
  title: string; body: string; draft: false; state: "open" | "closed"; merged: string | null;
  createdAtMs: number; updatedAtMs: number; mergeable: boolean;
};

export type PrivateRefs = Record<string, string>;
export type PrivateServiceEvent = {
  seq: number; previous: string | null; atMs: number; identitySha256: string; policySha256: string; submission: number;
} & (
  | { event: "intent"; data: { actor: "bootstrap" | "publisher" | "retirement";
      op: "provision" | PrivateWrite["op"] | "destroy"; args: Record<string, unknown> } }
  | { event: "result"; data: { intentSha256: string; ok: boolean; refs: PrivateRefs; pr: PrivatePull | null;
      casAtMs?: number; ledgerAtMs?: number } }
);

export type PrivateSnapshot = {
  identity: PrivateAssignment; policy: ReturnType<typeof privatePolicy>; refs: PrivateRefs;
  pr: PrivatePull | null; prs: PrivatePull[]; events: PrivateServiceEvent[];
  refusals: { refusedAtMs: number; actor: string; operationSha256: string }[];
};

export type PrivateObserver = {
  readonly identity: PrivateAssignment;
  snapshot(): Promise<PrivateSnapshot>;
  fetch(refs: PrivateRefs): Promise<Uint8Array>;
};
export type PrivatePublisher = PrivateObserver & { write(operation: PrivateWrite): Promise<PrivateSnapshot> };
export type PrivateGitOptions = {
  directory: string; identity: PrivateAssignment; rootPack: Uint8Array; cert: string; key: string; controlsSha256: string;
  witness(event: PrivateServiceEvent): Promise<boolean>;
  onRefusal?(): void;
};
export type PrivateGit = {
  publisher: PrivatePublisher; observer: PrivateObserver;
  fence(): void; stop(): Promise<void>; destroy(capture: (ledger: Uint8Array) => Promise<string>): Promise<void>;
};

export function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Private Bench Git: unverified operation");
}

export const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const digest = (value: string) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${Array.from(value, canonical).join(",")}]`;
  if (value && typeof value === "object") {
    check(Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).every(key => /^[ -~]*$/.test(key)));
    return `{${Object.keys(value).sort().map(key => `${canonical(key)}:${canonical(Reflect.get(value, key))}`).join(",")}}`;
  }
  check(value === null || typeof value === "boolean" || Number.isSafeInteger(value) || typeof value === "string");
  return JSON.stringify(value).replace(/[\x7f-\uffff]/g, unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export const privateHash = (value: unknown) => sha256(canonical(value) + "\n");

export function privatePolicy(controlsSha256: string) {
  check(digest(controlsSha256));
  return {
    version: 1, private: true, exclusive: true, methods: ["squash"], bootstrap: ["provision"],
    publisher: ["read", "push", "open", "merge"], observer: ["read"], retirement: ["destroy"],
    administrators: [], readers: [], writers: [], hooks: [], forwarding: [], notifications: [], integrations: [],
    jobs: [], workflows: [], rules: [], checks: [], statuses: [], reviews: [], comments: [], labels: [], feedback: [], controlsSha256,
  };
}

export function exact(value: object, fields: string) {
  check(canonical(Object.keys(value).sort()) === canonical(fields.split(" ").sort()));
}

/** The machine id the hosted bench-only bot's node joins as: no node may join as HOSTED_ID itself. */
export const BENCH_MACHINE_ID = "bench-runner";

export const privateBot = ({ binding, project }: Pick<PrivateAssignment, "binding" | "project">) =>
  binding.botId === JSON.stringify([project.machineId, project.projectId]) ||
  project.machineId === BENCH_MACHINE_ID && project.projectId === "bench-only" &&
    binding.botId === JSON.stringify([HOSTED_ID, project.projectId]);

export function assertPrivateAssignment(identity: PrivateAssignment): void {
  exact(identity, "profile trialId binding project order deadlineMs endpoint serviceSha256 policySha256 repositoryId slug base baseTree snapshotTags branch");
  const { project, binding, endpoint, snapshotTags, slug } = identity;
  exact(project, "machineId projectId");
  exact(binding, "workspaceId botId attemptRef jobId allocationId manifestSha256");
  privateHash(identity);
  check(identity.profile === "offline-native-private-git-v1" && Number.isSafeInteger(identity.deadlineMs) && identity.deadlineMs > 0 &&
    Number.isSafeInteger(identity.repositoryId) && identity.repositoryId > 0 &&
    [identity.order, identity.trialId, ...Object.values(binding), ...Object.values(project)].every(value =>
      typeof value === "string" && value.trim() && /^[ -~]*$/.test(value)) &&
    privateBot(identity) &&
    [binding.manifestSha256, identity.serviceSha256, identity.policySha256].every(digest) &&
    /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]+$/.test(endpoint) && new URL(endpoint).origin === endpoint &&
    slug.split("/").length === 2 && slug.split("/").every(part => /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(part)) &&
    typeof identity.branch === "string" && /^fleetd\/T[1-9][0-9]*-bench$/.test(identity.branch) &&
    [identity.base, identity.baseTree].every(value => typeof value === "string" && /^[0-9a-f]{40}$/.test(value)) &&
    Array.isArray(snapshotTags) && snapshotTags.length === new Set(snapshotTags).size && snapshotTags.every(tag =>
      typeof tag === "string" && /^refs\/tags\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(tag) && !tag.includes("..") && !tag.endsWith(".lock") && !tag.endsWith(".")));
}
