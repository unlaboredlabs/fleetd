import { useMemo, useState } from "react";
import { cx } from "../../ui";
import { diffChunks } from "./diff";
import s from "./settings.module.css";

/** Unchanged paragraphs kept around a change; longer unchanged runs fold behind a click. */
const CONTEXT = 1;

/** The text `before` → `after`, by paragraph with changed words marked. */
export function DiffBlock(props: { before: string; after: string; label: string }) {
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const chunks = useMemo(() => diffChunks(props.before, props.after, open, CONTEXT), [props.before, props.after, open]);
  return (
    <div className={s.diff} role="region" aria-label={props.label} data-text="code">
      {chunks.map((c) =>
        c.t === "fold" ? (
          <button key={`f${c.from}`} type="button" className={s.diffFold} onClick={() => setOpen(new Set(open).add(c.from))}>
            {c.count} unchanged {c.count === 1 ? "line" : "lines"}: show
          </button>
        ) : (
          <div key={c.ix} className={cx(s.diffLine, c.line.op === "add" ? s.diffAdd : c.line.op === "del" ? s.diffDel : s.diffSame)}>
            <span className={s.diffSign} aria-hidden>
              {c.line.op === "add" ? "+" : c.line.op === "del" ? "−" : ""}
            </span>
            <span>
              <span className={s.srOnly}>{c.line.op === "add" ? "Added: " : c.line.op === "del" ? "Removed: " : ""}</span>
              {c.line.words
                ? c.line.words.map((w, k) => (
                    <span key={k} className={w.op === "add" ? s.wordAdd : w.op === "del" ? s.wordDel : undefined}>
                      {w.text}
                    </span>
                  ))
                : c.line.text || " "}
            </span>
          </div>
        ),
      )}
    </div>
  );
}
