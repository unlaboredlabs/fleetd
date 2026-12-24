// An app-server reports a running *thread* total, the last model request and quota windows.
// A resume also replays the previous turn's usage. Never bill that history to the new run.
import type { RunFailure, RunUsage } from "../../../shared/sessions.ts";
import { resetMs } from "../../../shared/limit_text.ts";
import { headUtf16 } from "../../util.ts";
import { classify as openaiFailure, KEY_TEXT, SIGNIN_TEXT } from "../codex_spec.ts";
import type { RateLimit } from "./events.ts";
import { classify, evidence } from "./failure.ts";

type Wire = Record<string, any>;
const tokens = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0;

export class CodexUsage {
  #previous: Wire | undefined;
  usage?: RunUsage;
  /** The part of `usage` in requests `isLong` says are priced as long ones, by their prompt's tokens. */
  long?: RunUsage;

  constructor(previous?: Wire, private readonly isLong: (prompt: number) => boolean = () => false) { this.#previous = previous; }

  update({ total, last }: Wire): { usage: RunUsage; output: number; reasoning: number } | undefined {
    if (!total || !last) return;
    const before = this.#previous;
    if (before && tokens(total.totalTokens) <= tokens(before.totalTokens)) return;
    this.#previous = total;
    const delta = (key: string) => before ? Math.max(0, tokens(total[key]) - tokens(before[key])) : tokens(last[key]);
    const output = delta("outputTokens");
    const reasoning = delta("reasoningOutputTokens");
    // OpenAI's input includes cache hits (see estimateReviewCostUsd), and output already
    // includes reasoning. Keep the latter breakdown on the model.message span only.
    const plus = (was: RunUsage | undefined): RunUsage => ({
      inputTokens: (was?.inputTokens ?? 0) + delta("inputTokens"),
      cacheReadInputTokens: (was?.cacheReadInputTokens ?? 0) + delta("cachedInputTokens"),
      cacheCreationInputTokens: (was?.cacheCreationInputTokens ?? 0) + delta("cacheWriteInputTokens"),
      outputTokens: (was?.outputTokens ?? 0) + output,
    });
    this.usage = plus(this.usage);
    if (this.isLong(tokens(last.inputTokens))) this.long = plus(this.long);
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

// A failed Responses stream has a message, whereas Codex sometimes gives a direct HTTP error
// as the raw JSON body. Preserve the refusal and the provider code without the envelope.
function reason(text: string): string {
  try {
    const body = JSON.parse(text);
    const detail = body?.error ?? body?.detail;
    if (typeof detail === "string") return detail;
    if (typeof detail?.message === "string") return detail.code && !detail.message.includes(detail.code) ? `${detail.code}: ${detail.message}` : detail.message;
  } catch {}
  return text;
}

export function codexFailure(error: Wire, apiKey: boolean, nowMs: number, limit?: RateLimit): RunFailure {
  const info = error.codexErrorInfo ?? error.data?.codexErrorInfo;
  const kind = typeof info === "string" ? info : Object.keys(info ?? {})[0] ?? "";
  const detail = typeof error.message === "string" ? diagnostic(reason(error.message)) : "";
  const status = tokens(info?.[kind]?.httpStatusCode) || Number(/(?:status(?: code)?[: ]+|HTTP )(\d{3})\b/i.exec(detail)?.[1]) || undefined;
  const fail = (cls: RunFailure["class"], message: string): RunFailure => ({ class: cls, message: headUtf16(message, 4000), retries: 0, ...(status ? { apiStatus: status } : {}) });
  const message = detail || `Codex reported ${kind || "an error"} without an explanation.`;
  if (kind === "unauthorized" || status === 401 || /invalid_api_key|incorrect api key|authentication failed/i.test(detail)) {
    return fail("auth", apiKey ? KEY_TEXT : SIGNIN_TEXT);
  }
  if (/SpendLimitExceeded$/.test(kind) || /insufficient_quota|billing_hard_limit|spend_limit|exceeded your current quota/i.test(detail)) return fail("usage_limit", message);
  if (kind === "usageLimitExceeded" || /usage_limit_reached|usage limit (?:has been )?reached/i.test(detail) || (!apiKey && status === 429 && limit)) {
    return { ...fail("usage_limit", message), ...(limit?.resets_at ? { resetAt: new Date(limit.resets_at * 1000).toISOString() } : {}) };
  }
  const rateLimited = (words: string) => {
    const reset = resetMs(message, undefined, nowMs);
    return { ...fail("rate_limit", words), ...(reset !== undefined ? { resetAt: new Date(reset).toISOString() } : {}) };
  };
  if (kind === "rateLimitExceeded" || status === 429) return rateLimited(message);
  if (["cyberPolicy", "bioPolicy", "misalignmentPolicyViolation"].includes(kind)) return fail("content_safety", message);
  if (kind === "inferenceHookDenied") return fail("refused", message);
  const known = openaiFailure(message);
  if (known?.class === "rate_limit") return rateLimited(known.message);
  if (known) return fail(known.class, known.message);
  if (["contextWindowExceeded", "modelNotFound", "badRequest"].includes(kind)) return fail("invalid_request", message);
  if (["serverOverloaded", "internalServerError", "policyCapacityUnavailable"].includes(kind)) return fail("overloaded", message);
  const failure = classify(evidence({ isError: true, runner: "Codex", text: message, apiErrorStatus: status, nowMs }))!;
  if (failure.class === "other") {
    if (/^(httpConnectionFailed|responseStream|responseTooManyFailedAttempts)/.test(kind)) return fail("network", message);
    if (/\brequest_timeout\b|\bstream disconnected before completion\s*$|\bstream closed before response\.completed\b|\bidle timeout waiting for (?:SSE|websocket)\b/i.test(message)) return fail("network", message);
  }
  return failure;
}
