// An app-server reports a running *thread* total, the last model request and quota windows.
// A resume also replays the previous turn's usage. Never bill that history to the new run.
import type { RunFailure, RunUsage } from "../../../shared/sessions.ts";
import { headUtf16 } from "../../util.ts";
import type { RateLimit } from "./events.ts";
import { classify, evidence } from "./failure.ts";

type Wire = Record<string, any>;
const tokens = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0;

export class CodexUsage {
  #previous: Wire | undefined;
  usage?: RunUsage;

  constructor(previous?: Wire) { this.#previous = previous; }

  update({ total, last }: Wire): { usage: RunUsage; output: number; reasoning: number } | undefined {
    if (!total || !last) return;
    const before = this.#previous;
    if (before && tokens(total.totalTokens) <= tokens(before.totalTokens)) return;
    this.#previous = total;
    const delta = (key: string) => before ? Math.max(0, tokens(total[key]) - tokens(before[key])) : tokens(last[key]);
    const output = delta("outputTokens");
    const reasoning = delta("reasoningOutputTokens");
    const add = (key: keyof RunUsage, value: number) => (this.usage?.[key] ?? 0) + value;
    // OpenAI's input includes cache hits (see estimateReviewCostUsd), and output already
    // includes reasoning. Keep the latter breakdown on the model.message span only.
    this.usage = {
      inputTokens: add("inputTokens", delta("inputTokens")),
      cacheReadInputTokens: add("cacheReadInputTokens", delta("cachedInputTokens")),
      cacheCreationInputTokens: add("cacheCreationInputTokens", delta("cacheWriteInputTokens")),
      outputTokens: add("outputTokens", output),
    };
    return { usage: this.usage, output, reasoning };
  }
}

export function codexLimits(snapshot: Wire): RateLimit[] {
  return ["primary", "secondary"].flatMap((key) => {
    const window = snapshot?.[key];
    if (!Number.isFinite(window?.usedPercent)) return [];
    const reset = tokens(window.resetsAt);
    return [{
      status: window.usedPercent >= 100 ? "rejected" : "allowed",
      resets_at: reset && Number.isFinite(new Date(reset * 1000).getTime()) ? reset : null,
      limit_type: `${snapshot.limitId ?? "codex"}_${key}`,
      utilization: window.usedPercent / 100,
    }];
  });
}

// Diagnostics can quote Authorization headers, API keys, or the relay's capability URL.
export function diagnostic(text: string): string {
  return text.replace(/(?:https?:\/\/|bearer\s+|\bsk-|\beyJ)[^\s"']+/gi, "[redacted]");
}

export function codexFailure(error: Wire, apiKey: boolean, nowMs: number, limit?: RateLimit): RunFailure {
  const info = error.codexErrorInfo ?? error.data?.codexErrorInfo;
  const kind = typeof info === "string" ? info : Object.keys(info ?? {})[0] ?? "";
  const detail = typeof error.message === "string" ? diagnostic(error.message) : "";
  const status = tokens(info?.[kind]?.httpStatusCode) || Number(/(?:status(?: code)?[: ]+|HTTP )(\d{3})\b/i.exec(detail)?.[1]) || undefined;
  const fail = (cls: RunFailure["class"], message: string): RunFailure => ({ class: cls, message: headUtf16(message, 4000), retries: 0, ...(status ? { apiStatus: status } : {}) });
  const message = detail || `Codex reported ${kind || "an error"} without an explanation.`;
  if (kind === "unauthorized" || status === 401 || /invalid_api_key|incorrect api key|authentication failed/i.test(detail)) {
    return fail("auth", apiKey ? "OpenAI refused this API key. Check it in Settings › AI." : "Codex couldn't use this ChatGPT sign-in. Check it in Settings › AI.");
  }
  if (/SpendLimitExceeded$/.test(kind) || /insufficient_quota|billing_hard_limit|spend_limit|exceeded your current quota/i.test(detail)) return fail("usage_limit", message);
  if (kind === "usageLimitExceeded" || /usage_limit_reached|usage limit (?:has been )?reached/i.test(detail) || (!apiKey && status === 429 && limit)) {
    return { ...fail("usage_limit", message), ...(limit?.resets_at ? { resetAt: new Date(limit.resets_at * 1000).toISOString() } : {}) };
  }
  if (kind === "rateLimitExceeded" || status === 429) return fail("rate_limit", message);
  if (["cyberPolicy", "bioPolicy", "misalignmentPolicyViolation", "inferenceHookDenied"].includes(kind)) return fail("refused", message);
  if (["contextWindowExceeded", "modelNotFound", "badRequest"].includes(kind)) return fail("invalid_request", message);
  if (["serverOverloaded", "internalServerError", "policyCapacityUnavailable"].includes(kind)) return fail("overloaded", message);
  const failure = classify(evidence({ isError: true, runner: "Codex", text: message, apiErrorStatus: status, nowMs }))!;
  if (failure.class === "other" && /^(httpConnectionFailed|responseStream|responseTooManyFailedAttempts)/.test(kind)) return fail("network", message);
  return failure;
}
