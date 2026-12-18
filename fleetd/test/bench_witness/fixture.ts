import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { privateHash, type PrivateGitOptions } from "../../src/bench_git/index.ts";
import type { Controls } from "../../src/bench_witness/custody.ts";
import { repairPrompt, type Feedback } from "../../src/bench_witness/grade.ts";
import { startPrivateTrial, type TrialHost, type TrialOptions } from "../../src/bench_witness/index.ts";
import { fileSink, sha256 } from "../../src/bench_witness/store.ts";

const controls: Controls = {
  image: privateHash("image"), config: privateHash("config"), storage: privateHash("storage"), admin: privateHash("admin"),
  credentials: privateHash("credentials"), routes: privateHash("routes"), recipients: privateHash("recipients"),
  capabilities: privateHash("capabilities"), policy: privateHash("policy"), events: privateHash("events"), retention: privateHash("retention"),
  git: sha256(readFileSync("/usr/bin/git")), copies: privateHash("copies"),
};
export const fixtureControlsSha256 = privateHash(controls);
type Service = Pick<PrivateGitOptions, "identity" | "cert" | "key" | "rootPack">;
type Serial = { originalPrompt: string; grade(submission: number): Feedback & { passed: boolean }; delivered(dispatchId: string): string };

export async function witnessOptions(root: string, service: Service, host: TrialHost, serial?: Serial): Promise<TrialOptions> {
  const evidence = join(root, "evidence");
  await mkdir(evidence, { mode: 0o700 });
  const originalPrompt = serial?.originalPrompt ?? "Fixture";
  return {
    ...service, host, directory: join(root, "destination"), sink: fileSink(evidence), originalPrompt,
    captureLedger: async raw => sha256(raw), readback: async () => Date.now(), reconcile: async () => true,
    delivered: async dispatchId => serial!.delivered(dispatchId),
    async grade({ readbackAtMs, ...request }) {
      const { passed, ...feedback } = serial?.grade(request.submission) ?? { passed: true, failedGates: [], blockers: [] };
      const gradedAtMs = Date.now();
      return { ...request, passed, decision: passed ? "pass" : "repairable", reason: null, feedback, gradedAtMs,
        commonPassAtMs: passed ? gradedAtMs : null, nextPromptSha256: passed ? null : sha256(Buffer.from(repairPrompt(originalPrompt, feedback))) };
    },
    custody: {
      signal: new AbortController().signal,
      async measure() { return { ...controls }; },
      async export(history) { return { history, sourcesSha256: privateHash(history) }; },
      async quarantine(identitySha256) {
        return { identitySha256, revoked: true, routesStopped: true, hubStopped: true, copiesIsolated: true };
      },
      async revokeAndRemove(identitySha256) {
        return { identitySha256, copies: controls.copies, credentials: controls.credentials, routes: controls.routes,
          revoked: true, routesStopped: true, destroyed: true, hubStopped: true, remaining: [] };
      },
      async reconcile(history) {
        const digest = privateHash(history);
        return { history, checkpoint: { checkout: "removed", stopped: true, empty: true, relayDrained: true,
          emptyAfterDrain: true, terminalSha256: digest, observedSha256: digest },
          usage: { identitySha256: history.identitySha256, reconciled: true, digest }, lateEffects: [] };
      },
    },
  };
}

export async function witnessedTrial(root: string, service: Service, host: TrialHost, serial?: Serial) {
  return startPrivateTrial(await witnessOptions(root, service, host, serial));
}
