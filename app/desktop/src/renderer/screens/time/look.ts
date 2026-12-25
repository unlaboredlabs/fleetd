// How each part looks, once, for the table's swatches and bars, the legend and the timeline's canvas. A heading is one
// hue (blue, green, amber); its parts differ by shade and pattern: solid, a second shade or stripes, then an outline.
import type { CSSProperties } from "react";
import type { TimePart } from "../../../shared/timeParts";

const WORKING = "var(--series-1)";
const CHECKING = "color-mix(in srgb, var(--series-3) 85%, var(--text))";
const WAITING = "var(--warning)";

const DEEP = `color-mix(in srgb, ${CHECKING} 50%, var(--text))`;

/** CSS colours over the design tokens; `striped` draws the fill as diagonal stripes, over `under` if it has one. */
export interface Look {
  readonly fill?: string;
  readonly striped?: true;
  readonly under?: string;
  readonly edge?: string;
}

export const PART_LOOK: Record<TimePart, Look> = {
  thinking: { fill: WORKING },
  commands: { fill: `color-mix(in srgb, ${WORKING} 50%, var(--text))` },
  files: { fill: WORKING, striped: true, edge: WORKING },
  overhead: { edge: WORKING },
  unsplit: { fill: `color-mix(in srgb, ${WORKING} 50%, var(--bg))`, edge: WORKING },
  reviewing: { fill: CHECKING },
  // Striped: solid, its shade is too near to running commands'.
  fixing: { fill: DEEP, striped: true, under: CHECKING },
  review: { fill: DEEP },
  ci: { fill: `color-mix(in srgb, ${CHECKING} 50%, var(--bg))`, edge: CHECKING },
  conflicts: { fill: CHECKING, striped: true, edge: CHECKING },
  merge: { edge: CHECKING },
  you: { fill: WAITING },
  held: { fill: `color-mix(in srgb, ${WAITING} 50%, var(--bg))`, edge: WAITING },
  start: { fill: WAITING, striped: true, edge: WAITING },
  usage: { edge: WAITING },
};

/** Stripe and gap widths in px, the same on the page and on the canvas. */
export const STRIPE = { line: 1.5, gap: 3 } as const;

export const partStyle = (part: TimePart): CSSProperties => {
  const { fill, striped, under = "transparent", edge } = PART_LOOK[part];
  const { line, gap } = STRIPE;
  return {
    ...(fill === undefined
      ? {}
      : { background: striped ? `repeating-linear-gradient(-45deg, ${fill} 0 ${line}px, ${under} ${line}px ${line + gap}px)` : fill }),
    ...(edge === undefined ? {} : { border: `1px solid ${edge}` }),
  };
};
