// What every report block reads from the page: its own width, the resolved theme and text widths.
import { useEffect, useRef, useState, type RefObject } from "react";
import type { ReportTheme } from "../../../shared/reportBlocks";
import { observeSize } from "../text/observeSize";

/** The element's content width, kept as it resizes; 0 before the first measure. */
export function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const read = () => {
      const next = Math.floor(el.clientWidth);
      setWidth((prev) => (prev === next ? prev : next));
    };
    read();
    return observeSize(el, read);
  }, []);
  return [ref, width];
}

const themeNow = (): ReportTheme => (document.documentElement.dataset["theme"] === "dark" ? "dark" : "light");

/** The theme <html> shows (applyTheme's data-theme), following it as it changes. */
export function useReportTheme(): ReportTheme {
  const [theme, setTheme] = useState(themeNow);
  useEffect(() => {
    const watch = new MutationObserver(() => setTheme(themeNow()));
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => watch.disconnect();
  }, []);
  return theme;
}

let canvas: CanvasRenderingContext2D | null | undefined;
let family: string | undefined;

/** The width `text` takes in the app's sans at `size` px and `weight`; an estimate where there's no canvas (tests). */
export function textWidth(text: string, size: number, weight = 400): number {
  if (canvas === undefined) {
    try {
      canvas = document.createElement("canvas").getContext("2d");
    } catch {
      canvas = null;
    }
    family = getComputedStyle(document.documentElement).getPropertyValue("--font-sans").trim() || "system-ui, sans-serif";
  }
  if (canvas === null) return text.length * size * 0.56;
  canvas.font = `${String(weight)} ${String(size)}px ${family ?? "sans-serif"}`;
  return canvas.measureText(text).width;
}

/** `text` cut with an ellipsis to fit `max` px. */
export function fitText(text: string, max: number, size: number, weight = 400): string {
  if (textWidth(text, size, weight) <= max) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textWidth(`${text.slice(0, mid).trimEnd()}…`, size, weight) <= max) lo = mid;
    else hi = mid - 1;
  }
  return lo === 0 ? "…" : `${text.slice(0, lo).trimEnd()}…`;
}
