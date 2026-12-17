import { isDeepStrictEqual as same } from "node:util";
import { privateHash } from "../bench_git/index.ts";
import { requireBench } from "../hub/train/bench_store.ts";
import { sha256 } from "./store.ts";

export type GradeRequest = {
  identitySha256: string; submission: number; number: number; merged: string; tree: string;
  changeSha256: string; landedSha256: string; readbackAtMs: number;
};
export type Feedback = { failedGates: string[]; blockers: string[] };
export type Grade = Omit<GradeRequest, "readbackAtMs"> & {
  decision: "pass" | "repairable" | "terminal"; reason: null | "loss" | "exhausted" | "unusable" | "unavailable";
  passed: boolean | null; feedback: Feedback; nextPromptSha256: string | null; gradedAtMs: number;
  commonPassAtMs: number | null;
};

export function repairPrompt(original: string, { failedGates, blockers }: Feedback) {
  return `${original}\nRepair this submission. Failed gates: ${failedGates.join(", ")}\n${blockers.join("\n")}`;
}

export function checkGrade(request: GradeRequest, original: string, received: Grade) {
  const { identitySha256, submission, readbackAtMs, ...landing } = request;
  const { decision, reason, passed, feedback, nextPromptSha256, gradedAtMs, commonPassAtMs } = received;
  const grade = { ...landing, decision, reason, passed, feedback, nextPromptSha256, gradedAtMs, commonPassAtMs };
  const source = { identitySha256, submission, ...grade };
  requireBench(same(received, source) && readbackAtMs <= gradedAtMs && gradedAtMs <= Date.now());
  const { failedGates, blockers } = feedback;
  requireBench(same(feedback, { failedGates, blockers }) && Array.isArray(failedGates) && Array.isArray(blockers));
  if (decision === "repairable") {
    requireBench(reason === null && passed === false && submission < 4 && commonPassAtMs === null && failedGates.length &&
      same(failedGates, ["hidden", "ci", "judge"].filter(gate => failedGates.includes(gate))) &&
      (blockers.length > 0) === failedGates.includes("judge") && blockers.every(text => typeof text === "string" && text.trim() && !text.includes("\0")) &&
      nextPromptSha256 === sha256(Buffer.from(repairPrompt(original, feedback))));
  } else {
    requireBench(!failedGates.length && !blockers.length && nextPromptSha256 === null);
    if (decision === "pass") {
      requireBench(passed === true && reason === null && commonPassAtMs !== null && readbackAtMs <= commonPassAtMs && commonPassAtMs <= gradedAtMs);
    } else {
      requireBench(decision === "terminal" && commonPassAtMs === null && (passed === false || passed === null) &&
        (reason === "unusable" || (reason === "unavailable" || reason === "loss") && passed === null ||
          reason === "exhausted" && submission === 4 && passed === false));
    }
  }
  return { ...grade, sourceSha256: privateHash(source) };
}
