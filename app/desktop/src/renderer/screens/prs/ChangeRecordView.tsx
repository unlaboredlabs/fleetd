// Durable change record views: strict check results, recorded reviewer sign-offs, and full change history.
import { ExternalLink } from "lucide-react";
import { useState } from "react";
import type { ChangeCheck, ChangeReviewer, ChangeStep } from "../../../shared/contracts";
import { hostOf, isWebUrl } from "../../../shared/gitHost";
import { Button, StatusChip, Text, Truncate, cx } from "../../ui";
import { CheckIcon } from "./Bits";
import { whoWords } from "./changeCalls";
import { VERDICT_WORD, when, type Tone } from "./words";
import s from "./prs.module.css";

const PASSED_SHOWN = 5;
const HISTORY_SHOWN = 6;

const openHost = (url: string): void => {
  void window.fleetd.openExternal(url);
};

/**
 * Strict check interpretation per contract section 7:
 * ONLY "success" is green ("done"). "skipped" and "not_started" show as "didn't run" ("idle").
 */
export function recordCheckWord(result: string): { readonly text: string; readonly tone: Tone } {
  switch (result) {
    case "success":
      return { text: "passed", tone: "done" };
    case "failure":
      return { text: "failed", tone: "failed" };
    case "timed_out":
      return { text: "timed out", tone: "failed" };
    case "cancelled":
      return { text: "cancelled", tone: "failed" };
    case "action_required":
      return { text: "action required", tone: "failed" };
    case "pending":
    case "queued":
    case "in_progress":
    case "running":
      return { text: "running", tone: "working" };
    case "skipped":
    case "not_started":
      return { text: "didn’t run", tone: "working" };
    default:
      return { text: result.replaceAll("_", " "), tone: "working" };
  }
}

const RANK: Readonly<Record<Tone, number>> = { failed: 0, "needs-you": 1, working: 2, done: 3, quiet: 4, idle: 5 };

/** Checks from `ChangeRecord.checks`, used when `data.checks` is absent or empty. */
export function RecordChecks({ repo, checks, now }: { repo: string; checks: readonly ChangeCheck[]; now: number }) {
  const [all, setAll] = useState(false);
  const sorted = checks
    .map((c, i) => ({ c, i, word: recordCheckWord(c.result) }))
    .sort((a, b) => RANK[a.word.tone] - RANK[b.word.tone] || a.i - b.i);
  const firstDone = sorted.findIndex((x) => x.word.tone !== "failed" && x.word.tone !== "working");
  const cut = firstDone === -1 ? sorted.length : firstDone + PASSED_SHOWN;
  const shown = all ? sorted : sorted.slice(0, cut);

  return (
    <>
      <ul className={s.checks}>
        {shown.map(({ c, word }, i) => (
          <li key={`${c.name}\u0000${String(i)}`} className={s.check}>
            <CheckIcon tone={word.tone} label={word.text} />
            <span className={s.checkName} data-text="code">
              <Truncate size="sm">{c.name}</Truncate>
            </span>
            {word.tone !== "done" || word.text !== "passed" ? (
              <Text size="xs" tone={word.tone === "failed" ? "danger" : "quiet"}>
                {word.text}
              </Text>
            ) : null}
            {c.at !== undefined ? (
              <span className={s.checkTook}>
                <Text size="xs" tone="faint" tabular>
                  {when(c.at, now)}
                </Text>
              </span>
            ) : null}
            {isWebUrl(c.url) ? (
              <Button variant="quiet" iconOnly aria-label={`Open ${c.name} on ${hostOf(repo).name}`} onClick={() => openHost(c.url ?? "")}>
                <ExternalLink aria-hidden />
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {sorted.length > shown.length ? (
        <div className={s.moreRow}>
          <Button variant="quiet" onClick={() => setAll(true)}>
            {`Show ${String(sorted.length - shown.length)} more`}
          </Button>
        </div>
      ) : null}
    </>
  );
}

/** Recorded reviewers from `ChangeRecord.reviewers` (used inside Review when no council summary is present). */
export function RecordReviewers({
  repo,
  reviewers,
  now,
  models,
}: {
  repo: string;
  reviewers: readonly ChangeReviewer[];
  now: number;
  models?: ReadonlyMap<string, string> | undefined;
}) {
  if (reviewers.length === 0) return null;
  return (
    <ul className={s.checks} aria-label="Reviewers">
      {reviewers.map((r, i) => {
        const verdict = VERDICT_WORD[r.verdict] ?? { text: r.verdict.replaceAll("_", " "), tone: "quiet" as const };
        const name = whoWords(r.who, repo, { model: r.model, models });
        const extraModel = r.model !== undefined && r.model !== "" && r.model !== name ? r.model : undefined;
        return (
          <li key={`${r.at}\u0000${String(i)}`} className={s.recordRow}>
            <div className={s.recordHead}>
              <Text size="sm" strong>
                {name}
              </Text>
              <StatusChip tone={verdict.tone}>{verdict.text}</StatusChip>
            </div>
            <div className={s.recordSub}>
              {extraModel !== undefined ? (
                <Text size="xs" tone="quiet">
                  {extraModel}
                </Text>
              ) : null}
              {r.headSha !== "" ? (
                <span className={s.recordSha} data-text="code">
                  <Text size="xs" tone="faint" mono tabular>
                    {r.headSha.slice(0, 7)}
                  </Text>
                </span>
              ) : null}
              <Text size="xs" tone="faint" tabular>
                {when(r.at, now)}
              </Text>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** Durable audit history from `ChangeRecord.history` (oldest first in contract; shown newest first to match the timeline). */
export function RecordHistory({
  repo,
  steps,
  now,
  models,
}: {
  repo: string;
  steps: readonly ChangeStep[];
  now: number;
  models?: ReadonlyMap<string, string> | undefined;
}) {
  const [all, setAll] = useState(false);
  const newestFirst = [...steps].reverse();
  const shown = all ? newestFirst : newestFirst.slice(0, HISTORY_SHOWN);
  return (
    <>
      <ol className={s.history}>
        {shown.map((step, i) => {
          const actor = step.who !== undefined ? whoWords(step.who, repo, { models }) : undefined;
          return (
            <li key={`${step.at}\u0000${step.what}\u0000${String(i)}`} className={cx(s.step, i === 0 && s.stepNow)}>
              <span className={s.stepDot} aria-hidden />
              <span className={s.stepBody}>
                <Text size="sm" tone={i === 0 ? "default" : "quiet"}>
                  {step.text}
                </Text>
                {actor !== undefined ? (
                  <Text size="xs" tone="faint">
                    {actor}
                  </Text>
                ) : null}
              </span>
              <span className={s.historyWhen}>
                <Text size="xs" tone="faint" tabular>
                  {when(step.at, now)}
                </Text>
              </span>
            </li>
          );
        })}
      </ol>
      {newestFirst.length > shown.length ? (
        <div className={s.moreRow}>
          <Button variant="quiet" onClick={() => setAll(true)}>
            {`Show ${String(newestFirst.length - shown.length)} earlier`}
          </Button>
        </div>
      ) : null}
    </>
  );
}
