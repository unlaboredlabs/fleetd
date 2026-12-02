// A chat line that isn't a message, folded: a short centred label that says what it is, with its time, and nothing of
// its content and no chevron. Pressed, it opens to its content right under it; pressed again, it folds. Whether it is
// open outlives the row (the list unmounts rows scrolled away), so a line read stays open until folded.
import { useState, type ReactNode } from "react";
import type { ChatMessage } from "../../../shared/contracts";
import { cx, Text } from "../../ui";
import type { Row } from "./model";
import { shortClock } from "./format";
import { KeptBody } from "./KeptWorktrees";
import { RefreshedBody, RememberedUndo } from "./Remembered";
import { SetupChangedLine } from "./SetupChanged";
import { SkillSavedLine } from "./SkillSaved";
import type { ProjectRef } from "./slots";
import { partsOf, systemLabelOf } from "./systemLines";
import { OpenedFromLabel } from "../inline/InlineChatItem";
import { InlineText } from "./text";
import s from "./view.module.css";

const opened = new Set<string>();

export function useOpened(id: string): [boolean, () => void] {
  const [open, setOpen] = useState(() => opened.has(id));
  const toggle = () => {
    if (open) opened.delete(id);
    else opened.add(id);
    setOpen(!open);
  };
  return [open, toggle];
}

export function SystemLine({
  id,
  label,
  at,
  tone,
  entry,
  wide,
  children,
}: {
  id: string;
  label: string;
  at?: string | undefined;
  tone?: "quiet" | "danger" | "warning" | undefined;
  /** The row's data-entry, for tests and the list's keys. */
  entry: string;
  /** Its content takes the column's width (a message, a card), not the centred measure of a line. */
  wide?: boolean;
  children: ReactNode;
}) {
  const [open, toggle] = useOpened(id);
  return (
    <div className={cx(s.sys, open && s.sysOpen)} data-entry={entry} data-system-line="" data-glide="row">
      <button type="button" className={cx(s.sysLabel, tone === "danger" && s.sysDanger, tone === "warning" && s.sysWarning)} aria-expanded={open} onClick={toggle}>
        <span className={s.sysWords}>{label}</span>
        {at === undefined || at === "" ? null : <span className={s.sysTime}>{at}</span>}
      </button>
      {open ? <div className={cx(s.sysBody, wide === true && s.sysWide)}>{children}</div> : null}
    </div>
  );
}

/** What a memory line says once opened: its entry, why it was forgotten, Undo. */
function RememberedBody({ project, message }: { project: ProjectRef; message: ChatMessage }) {
  const r = message.remembered;
  if (r === undefined) return null;
  return (
    <div className={s.sysText}>
      <InlineText size="sm" tone="inherit" text={r.text} project={project} />
      {r.reason !== undefined ? <InlineText size="sm" tone="quiet" text={`Why: ${r.reason}`} /> : null}
      <div className={s.sysActions}>
        <RememberedUndo project={project} message={message} />
      </div>
    </div>
  );
}

/** An event row's content, opened: what each kind of line says and lets you do. */
export function EventBody({ project, message }: { project: ProjectRef; message: ChatMessage }) {
  if (message.remembered !== undefined) return <RememberedBody project={project} message={message} />;
  if (message.setupChanged !== undefined)
    return (
      <div className={s.sysText}>
        <SetupChangedLine project={project} message={message} changed={message.setupChanged} />
      </div>
    );
  if (message.skillSaved !== undefined)
    return (
      <div className={s.sysText}>
        <SkillSavedLine project={project} saved={message.skillSaved} />
      </div>
    );
  if (message.memoryRefreshed !== undefined) return <RefreshedBody project={project} message={message} refreshed={message.memoryRefreshed} />;
  if (message.worktreesKept !== undefined) return <KeptBody message={message} kept={message.worktreesKept} />;
  return <InlineText size="sm" tone="quiet" text={message.text} project={project} />;
}

/** A part's lines, opened: each with what it is and when (when there are several), then its content. */
function RunList({ rows, project, render, heads }: { rows: readonly Row[]; project: ProjectRef; render: (r: Row) => ReactNode; heads: boolean }) {
  return (
    <div role="list" className={s.run}>
      {rows.map((r) =>
        r.kind === "inline" ? (
          <div role="listitem" key={r.key} className={s.runEntry}>
            <OpenedFromLabel.Provider value={true}>{render(r)}</OpenedFromLabel.Provider>
          </div>
        ) : "item" in r ? (
          <div role="listitem" key={r.key} className={s.runEntry}>
            {heads ? (
              <div className={s.runHead}>
                <Text size="xs" tone="quiet" strong>
                  {systemLabelOf(r)?.label}
                </Text>
                <span className={s.sysTime}>{shortClock(r.item.at)}</span>
              </div>
            ) : null}
            {r.kind === "message" ? render(r) : r.item.message !== undefined ? <EventBody project={project} message={r.item.message} /> : null}
          </div>
        ) : null,
      )}
    </div>
  );
}

/**
 * A run of lines with nothing between them: one centred line of labels, one per kind ("Remembered · Repo added · Skill
 * saved", "5 texts with Tern"), each opening only its own lines under the line, one at a time.
 */
export function FoldLine({ row, project, render }: { row: Extract<Row, { kind: "fold" }>; project: ProjectRef; render: (r: Row) => ReactNode }) {
  const parts = partsOf(row.rows);
  const [open, setOpen] = useState<string | undefined>(() => parts.find((p) => opened.has(p.key))?.key);
  const shown = parts.find((p) => p.key === open);
  const toggle = (key: string) => {
    for (const p of parts) opened.delete(p.key);
    if (open !== key) opened.add(key);
    setOpen(open === key ? undefined : key);
  };
  const timeOf = (rows: readonly Row[]) => {
    const last = rows.at(-1);
    return last !== undefined && "item" in last ? shortClock(last.item.at) : undefined;
  };
  return (
    <div className={cx(s.sys, shown !== undefined && s.sysOpen)} data-entry="fold" data-system-line="" data-glide="row">
      <div className={s.sysRow}>
        {parts.map((p, n) => (
          <span key={p.key} className={s.sysRowPart}>
            {n > 0 ? <span className={s.sysDot} aria-hidden>·</span> : null}
            <button type="button" className={cx(s.sysLabel, open === p.key && s.sysPressed)} aria-expanded={open === p.key} onClick={() => toggle(p.key)}>
              <span className={s.sysWords}>{p.label}</span>
              {n === parts.length - 1 ? <span className={s.sysTime}>{timeOf(p.rows)}</span> : null}
            </button>
          </span>
        ))}
      </div>
      {shown !== undefined ? (
        <div className={cx(s.sysBody, (shown.rows.length > 1 || shown.rows.some((r) => r.kind !== "event")) && s.sysWide)}>
          <RunList rows={shown.rows} project={project} render={render} heads={shown.rows.length > 1} />
        </div>
      ) : null}
    </div>
  );
}
