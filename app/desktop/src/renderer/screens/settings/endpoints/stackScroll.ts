import { useEffect, useLayoutEffect, useRef } from "react";
import s from "../settings.module.css";

/** Keeps where each level of a page stack was scrolled, so going back lands where the person left. */
export function useStackScroll(depth: number) {
  const mark = useRef<HTMLSpanElement>(null);
  const tops = useRef<number[]>([]);
  const at = useRef(depth);
  const scroller = () => mark.current?.closest<HTMLElement>(`.${s["detailScroll"] ?? ""}`) ?? null;
  useEffect(() => {
    const el = scroller();
    if (el === null) return;
    const on = () => void (tops.current[at.current] = el.scrollTop);
    el.addEventListener("scroll", on, { passive: true });
    return () => el.removeEventListener("scroll", on);
  });
  useLayoutEffect(() => {
    const back = depth < at.current;
    at.current = depth;
    const el = scroller();
    if (el !== null) el.scrollTop = back ? (tops.current[depth] ?? 0) : 0;
  }, [depth]);
  return mark;
}
