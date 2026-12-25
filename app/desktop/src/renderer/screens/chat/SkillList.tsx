// The composer's `$` list as it is drawn (SkillPicker.tsx has its keys, and loads it once the first chat has shown).
import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Text } from "../../ui";
import type { SkillOption } from "./skillPickerModel";
import s from "./skillPicker.module.css";

export function SkillList({ options, at, choose }: { options: readonly SkillOption[]; at: number; choose: (o: SkillOption) => void }) {
  // Drawn fixed over the chat, as menus are, just above the box's top edge.
  const anchor = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<CSSProperties>({});
  useLayoutEffect(() => {
    const measure = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (r) setPlace({ left: r.left + 8, width: Math.max(r.width - 16, 0), bottom: document.body.clientHeight - r.top + 4 });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  return (
    <div className={s.anchor} ref={anchor}>
      <ul className={s.list} style={place} role="listbox" aria-label="Skills">
        {options.map((o, i) => (
          <li
            key={o.name}
            role="option"
            aria-selected={i === at}
            className={s.option}
            data-active={i === at || undefined}
            onMouseDown={(e) => {
              e.preventDefault();
              choose(o);
            }}
          >
            <Text size="sm" strong>{`$${o.name}`}</Text>
            <Text size="xs" tone="quiet" className={s.description}>
              {o.description}
            </Text>
          </li>
        ))}
      </ul>
    </div>
  );
}
