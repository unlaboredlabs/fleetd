// What waits, in the bots' place: the job, its question, and a date once it is older than today. Under the pointer no
// row comes, goes or changes its height; that waits until the pointer has left. Rows stay see-through as they move: on
// a Mac the sidebar is the window's own material.
import { X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Tooltip } from "../../ui";
import type { Entry, Inbox } from "./inbox";
import { focusBox } from "./keys";
import type { InboxView } from "./on";
import { useSnapshot } from "./use";
import { dateOf, lineOf, saidWords } from "./words";
import s from "./inbox.module.css";

/** The pointer has left this long before the list moves again: from one row's × to the next it hasn't. */
const LEFT_MS = 60;
const OUT_MS = 340;
const HEIGHT_MS = 180;

export function List({ view }: { view: InboxView | undefined }) {
  // Kept as it was while it fades.
  const [last, setLast] = useState(view);
  if (view !== undefined && view !== last) setLast(view);
  const shown = view ?? last;
  return shown === undefined ? null : <Rows key={shown.inbox.key} inbox={shown.inbox} id={shown.id} open={view !== undefined} />;
}

interface Drawn {
  readonly entry: Entry;
  readonly phase: "there" | "in" | "out";
}

/** The rows to draw: the list's, those just come opening their room, and those just gone closing theirs where they were. */
const drawnOf = (was: readonly Drawn[] | undefined, rows: readonly Entry[]): readonly Drawn[] => {
  if (was === undefined) return rows.map((entry) => ({ entry, phase: "there" }));
  const before = new Map(was.map((d) => [d.entry.id, d]));
  const next: Drawn[] = rows.map((entry) => {
    const d = before.get(entry.id);
    return { entry, phase: d === undefined || d.phase === "out" ? "in" : d.phase };
  });
  was.forEach((d, i) => {
    if (rows.some((r) => r.id === d.entry.id)) return;
    const above = was.slice(0, i).findLast((a) => next.some((n) => n.entry.id === a.entry.id));
    next.splice(above === undefined ? 0 : next.findIndex((n) => n.entry.id === above.entry.id) + 1, 0, { entry: d.entry, phase: "out" });
  });
  return next;
};

function Rows({ inbox, id, open }: { inbox: Inbox; id: string; open: boolean }) {
  const { rows, over } = useSnapshot(inbox);
  const [state, setState] = useState(() => ({ rows, open, drawn: drawnOf(undefined, rows) }));
  // Closed it stays as it was seen; opened again it is simply the list of now.
  if (open !== state.open || (open && rows !== state.rows)) setState({ rows, open, drawn: open ? drawnOf(state.open ? state.drawn : undefined, rows) : state.drawn });
  const leaving = state.drawn.some((d) => d.phase === "out");
  useEffect(() => {
    if (!leaving || over) return;
    const t = setTimeout(() => setState((now) => ({ ...now, drawn: now.drawn.filter((d) => d.phase !== "out") })), OUT_MS);
    return () => clearTimeout(t);
  }, [leaving, over, state.drawn]);
  const left = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(left.current), []);
  return (
    <div
      className={s.list}
      data-over={over || undefined}
      role="region"
      aria-label="Questions"
      data-open={open || undefined}
      inert={!open}
      onPointerEnter={() => {
        clearTimeout(left.current);
        inbox.hover(true);
      }}
      onPointerLeave={() => {
        clearTimeout(left.current);
        left.current = setTimeout(() => inbox.hover(false), LEFT_MS);
      }}
    >
      {state.drawn.map(({ entry, phase }) => (
        <Row key={entry.id} inbox={inbox} entry={entry} phase={phase} current={entry.id === id} over={over} />
      ))}
    </div>
  );
}

function Row({ inbox, entry, phase, current, over }: { inbox: Inbox; entry: Entry; phase: Drawn["phase"]; current: boolean; over: boolean }) {
  const row = useRef<HTMLDivElement>(null);
  const height = useRef<number>(undefined);
  const { item, state } = entry;
  const waits = state === "waiting";
  const words = waits ? lineOf(item) : saidWords(entry.said);
  const job = item.job?.title;
  const date = waits ? dateOf(item.at) : undefined;
  // Its words changed: under the pointer the row keeps its height, else it takes the new one calmly.
  useLayoutEffect(() => {
    const el = row.current;
    if (el === null) return;
    const was = height.current;
    if (over) {
      if (el.style.height === "") el.style.height = `${String(el.offsetHeight)}px`;
      return;
    }
    el.style.height = "";
    const now = el.offsetHeight;
    height.current = now;
    if (was === undefined || Math.abs(was - now) < 1 || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const run = el.animate([{ height: `${String(was)}px` }, { height: `${String(now)}px` }], { duration: HEIGHT_MS, easing: "cubic-bezier(.2,0,0,1)" });
    return () => run.cancel();
  }, [words, over]);
  useEffect(() => {
    const el = row.current;
    if (!current || over || el === null) return;
    const reveal = () => el.scrollIntoView({ block: "nearest" });
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [current, over]);
  const side = waits ? (
    <>
      {date === undefined ? null : <span className={s.date}>{date}</span>}
      <Tooltip content="Dismiss" side="bottom">
        <button type="button" className={s.dismiss} tabIndex={-1} aria-label="Dismiss" onClick={() => inbox.dismiss(entry.id)}>
          <X aria-hidden />
        </button>
      </Tooltip>
    </>
  ) : state === "held" && entry.undoId !== undefined ? (
    <button type="button" className={s.undo} tabIndex={current ? 0 : -1} onClick={() => (inbox.undo(entry.id), focusBox())}>
      Undo
    </button>
  ) : null;
  const dot = entry.failed === true ? <span className={s.dot} data-done={!waits || undefined} role="img" aria-label="Failed" /> : null;
  return (
    <div className={s.slot} data-phase={phase === "there" ? undefined : phase} inert={phase === "out"}>
      <div className={s.clip}>
        <div ref={row} className={s.row} data-state={state} data-on={current || undefined} data-row="">
          <button type="button" className={s.opens} tabIndex={current ? 0 : -1} aria-current={current || undefined} aria-label={job === undefined ? words : `${job}: ${words}`} onClick={() => (inbox.show(entry.id, true), focusBox())} />
          {job === undefined ? (
            <div className={s.top}>
              {dot}
              <p className={s.words}>{words}</p>
              {side}
            </div>
          ) : (
            <>
              <div className={s.top}>
                {dot}
                <span className={s.name}>{job}</span>
                {side}
              </div>
              <p className={s.words}>{words}</p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
