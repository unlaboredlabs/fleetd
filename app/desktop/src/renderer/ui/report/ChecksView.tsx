// A ```checks block: pass, fail and warn items in two columns (one on a narrow report), each status its own shape
// and colour and named in words for a screen reader; the counts beside the title.
import { memo } from "react";
import type { CheckStatus, ReportChecks } from "../../../shared/reportBlocks";
import { Heading } from "./parts";
import r from "./report.module.css";

const WORD: Record<CheckStatus, string> = { pass: "Passed", fail: "Failed", warn: "Warning" };

export function CheckIcon({ status }: { status: CheckStatus }) {
  return (
    <svg className={r.checkIcon} data-status={status} viewBox="0 0 16 16" aria-hidden>
      {status === "pass" ? (
        <path d="M3.2 8.4 6.5 11.6 12.8 4.6" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      ) : status === "fail" ? (
        <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      ) : (
        <>
          <path d="M8 2.6 14 13.2H2Z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
          <path d="M8 6.8v2.9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <circle cx="8" cy="11.5" r="0.85" fill="currentColor" />
        </>
      )}
    </svg>
  );
}

export const ChecksView = memo(function ChecksView({ checks }: { checks: ReportChecks }) {
  const count = (s: CheckStatus) => checks.items.filter((i) => i.status === s).length;
  const counts = (["pass", "fail", "warn"] as const).filter((s) => count(s) > 0);
  return (
    <div className={r.block}>
      <Heading title={checks.title} subtitle={checks.subtitle}>
        {counts.length > 1 || checks.title !== undefined ? (
          <div className={r.counts}>
            {counts.map((s) => (
              <span key={s} className={r.count} aria-label={`${String(count(s))} ${WORD[s].toLowerCase()}`}>
                <CheckIcon status={s} />
                {count(s)}
              </span>
            ))}
          </div>
        ) : undefined}
      </Heading>
      <ul className={r.checks}>
        {checks.items.map((item, i) => (
          <li key={i}>
            <CheckIcon status={item.status} />
            <span className={r.checkText}>
              <span>
                <span className={r.srOnly}>{`${WORD[item.status]}: `}</span>
                {item.label}
              </span>
              {item.note !== undefined ? <span className={r.checkNote}>{item.note}</span> : null}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
});
