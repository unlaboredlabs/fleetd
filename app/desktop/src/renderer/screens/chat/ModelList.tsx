// The composer's `/` list of models as it is drawn (ModelPicker.tsx has its rows and keys, and loads it once the first
// chat has shown).
import { ChevronRight } from "lucide-react";
import { Fragment, useLayoutEffect, useRef } from "react";
import { cx, Text } from "../../ui";
import type { Choice } from "./ModelPicker";
import s from "./mentionPicker.module.css";

/** `step`: what is being picked; a new one starts at the top. */
export function ModelList({ id, rows, index, step, point, choose }: { id: string; rows: readonly Choice[]; index: number; step: object; point: (index: number) => void; choose: (row: Choice) => void }) {
  const selected = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    const option = selected.current;
    if (index === 0 && option?.parentElement) option.parentElement.scrollTop = 0;
    else option?.scrollIntoView({ block: "nearest" });
  }, [index, step]);
  return (
    <ul className={cx(s.list, s.models)} id={id} role="listbox" aria-label="Model picker">
      {rows.map((row, position) => (
        <Fragment key={`${row.group}:${row.title}:${row.model.model}`}>
          {row.group !== rows[position - 1]?.group ? <li role="presentation" className={cx(s.group, position > 0 && s.groupGap)}>{row.group}</li> : null}
          <li
            id={`${id}-${position}`}
            role="option"
            aria-selected={position === index}
            data-active={position === index || undefined}
            className={s.option}
            ref={position === index ? selected : undefined}
            onMouseMove={() => { if (index !== position) point(position); }}
            onMouseDown={(event) => { event.preventDefault(); choose(row); }}
          >
            <Text size="sm" className={s.name}>{row.title}</Text>
            {row.detail ? <Text size="xs" tone="quiet" className={s.name}>{row.detail}</Text> : null}
            {row.next ? <ChevronRight className={s.next} size={14} aria-hidden /> : null}
          </li>
        </Fragment>
      ))}
    </ul>
  );
}
