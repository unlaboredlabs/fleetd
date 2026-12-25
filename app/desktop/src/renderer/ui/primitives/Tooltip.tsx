import { Tooltip as T } from "radix-ui";
import { createContext, useContext, useState, type ReactNode, type SyntheticEvent } from "react";
import { cx } from "../lib/cx";
import s from "./Overlay.module.css";

const Provided = createContext(false);

/**
 * Whether the keys are what moves the focus: Tab, or an arrow through tabs. Focus also comes back to a button by itself,
 * as when Escape closes what it opened; a hint shown then covers what is under it, with no pointer there to leave it.
 */
let byKeys = false;
if (typeof document !== "undefined") {
  document.addEventListener("keydown", (e) => (byKeys = e.key === "Tab" || e.key.startsWith("Arrow")), true);
  document.addEventListener("pointerdown", () => (byKeys = false), true);
}

/** One provider at the root (inside <UiProvider>), so moving between tooltips skips the delay. */
export function TooltipProvider({ children }: { children: ReactNode }) {
  return (
    <Provided.Provider value>
      <T.Provider delayDuration={500} skipDelayDuration={300}>
        {children}
      </T.Provider>
    </Provided.Provider>
  );
}

export interface TooltipProps {
  content: ReactNode;
  children: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  /** Where along that side: the trigger's middle unless said. `offset` moves it along the side, `gap` off it. */
  align?: "start" | "center" | "end";
  offset?: number;
  gap?: number;
  /**
   * A sentence or two rather than a name: wider, in the text's own size (a Settings row's explanation). It leaves the
   * moment the pointer leaves the trigger, and never takes a press meant for what it covers.
   */
  prose?: boolean;
  /** Controlled open state; Truncate uses it to show only when the text is cut. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** How long the pointer rests before it shows, when not the app's usual: a field of small marks names each at once. */
  delay?: number;
}

/**
 * Whether an event that reached the trigger is the trigger's own: not one React brought up from a portal opened inside
 * it (a row's menu, a dialog), and not one on a tooltip's trigger nested inside it (a row's ⋯ inside a row's hint),
 * which shows its own. Left to Radix, the pointer crossing a row's open menu, or the keys moving through it, showed
 * the row's hint over the menu, and the pointer on the row's ⋯ showed the hint and the ⋯'s name together.
 */
const own = (e: SyntheticEvent): boolean => e.target instanceof Element && e.currentTarget.contains(e.target) && e.target.closest("[data-tip]") === e.currentTarget;

/**
 * A plain-text hint. The trigger must be a single focusable element (or forward its ref); one that only holds what
 * takes focus shows the hint while focus is inside it.
 */
export function Tooltip({ content, children, side = "top", align = "center", offset = 0, gap = 6, prose = false, open, onOpenChange, delay }: TooltipProps) {
  const [mine, setOwn] = useState(false);
  const provided = useContext(Provided);
  if (content == null || content === "") return <>{children}</>;
  const shown = open ?? mine;
  const change = (next: boolean) => {
    setOwn(next);
    onOpenChange?.(next);
  };
  // Not its own: it stays shut, and shuts if it was open (the pointer went on from the row's title to its ⋯).
  const guard = (e: SyntheticEvent) => {
    if (own(e)) return;
    e.preventDefault();
    if (shown) change(false);
  };
  const onFocus = (e: SyntheticEvent) => {
    if (byKeys) guard(e);
    else e.preventDefault();
  };
  const tip = (
    <T.Root open={shown} onOpenChange={change} disableHoverableContent={prose} {...(delay === undefined ? {} : { delayDuration: delay })}>
      <T.Trigger asChild data-tip="" onPointerMove={guard} onFocus={onFocus}>
        {children}
      </T.Trigger>
      {/* Gone the moment it closes. Left to Radix, a closed tooltip stays until its fade reports an end, and when the
          fade's start went unseen (a press, or reduced motion's 0 ms fade) that end never comes. */}
      {shown ? (
        <T.Portal>
          <T.Content className={cx(s.tooltip, prose && s.prose)} side={side} sideOffset={gap} align={align} alignOffset={offset} collisionPadding={8}>
            {content}
          </T.Content>
        </T.Portal>
      ) : null}
    </T.Root>
  );
  // Outside the app's provider (a part rendered alone) it brings its own.
  return provided ? tip : <TooltipProvider>{tip}</TooltipProvider>;
}
