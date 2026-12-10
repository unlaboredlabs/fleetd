import { memo, useLayoutEffect, useRef, useState, type ElementType, type KeyboardEvent, type MouseEvent } from "react";
import { Copy } from "lucide-react";
import { copyText } from "../lib/clipboard";
import { cx } from "../lib/cx";
import { Button } from "../primitives/Button";
import { Popover, PopoverAnchor, PopoverContent } from "../primitives/Popover";
import { Tooltip } from "../primitives/Tooltip";
import { textClass, type TextStyleProps } from "./Text";
import { isCut, observeSize } from "./observeSize";
import { RefText } from "./Refs";
import s from "./text.module.css";

export interface TruncateProps extends TextStyleProps {
  /** The full text. Plain text only, so the tooltip and the copy hold exactly what was cut. */
  children: string;
  as?: ElementType;
  /** Lines before the ellipsis; 1 for titles, breadcrumbs, branch names and table cells. */
  lines?: number;
  /**
   * What a click (or Enter) on cut text does: `popover` shows the full text with Copy (default), `inline` unfolds
   * it in place, `none` only tooltips (inside a row that opens the item on click, so the click stays the row's).
   */
  expand?: "popover" | "inline" | "none";
  inline?: boolean;
  className?: string | undefined;
}

/**
 * A single-line (or clamped) slot. When the text does not fit it ends in an ellipsis, the full text shows in a
 * tooltip on hover, and the text becomes a focusable button whose click or Enter expands or copies it. When it
 * fits, it is plain text with no affordances, and no tooltip or popover is mounted for it. Memoized: its props are a
 * string and a few flags, so a row or a list that renders again leaves its truncated text alone.
 */
export const Truncate = memo(function Truncate({ children, as: As = "span", lines = 1, expand = "popover", inline, className, ...style }: TruncateProps) {
  const elRef = useRef<HTMLElement | null>(null);
  const [cut, setCut] = useState(false);
  const [armed, setArmed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [tipOpen, setTipOpen] = useState(false);
  const [popOpen, setPopOpen] = useState(false);
  const refocus = useRef(false);

  useLayoutEffect(() => {
    const el = elRef.current;
    // Right after a swap this can still hold the node React just removed; the next run has the new one.
    if (!el?.isConnected) return;
    if (refocus.current) {
      refocus.current = false;
      el.focus();
    }
    // When `expand === "none"`, truncation has no keyboard/click affordance — only a hover tooltip, so skip eager
    // ResizeObserver registration across hundreds of list rows and measure lazily on pointer enter or focus.
    if (expanded || expand === "none") return;
    // Measured by the observer's first report, which comes once the page has laid out: measuring here would make the
    // browser lay out the page for each list that mounts (60 rows of ⌘K, every sidebar row), before it paints. The
    // ellipsis is CSS's, so the text looks the same meanwhile; only its tooltip waits for that report.
    return observeSize(el, () => setCut(isCut(el)));
  }, [children, lines, expanded, expand, As]);

  // fleetd's ids in its words show as their names (RefText); code (mono) is shown as written.
  const shown = style.mono === true ? children : <RefText text={children} inRow />;

  const toggleInline = (next: boolean, fromKeyboard: boolean) => {
    refocus.current = fromKeyboard;
    setExpanded(next);
  };

  if (expanded) {
    return (
      <As
        ref={elRef}
        data-text="wrap"
        tabIndex={0}
        role="button"
        aria-expanded
        className={cx(s.text, s.expanded, textClass(style), s.clickable, className)}
        title="Click to fold"
        onClick={(e: MouseEvent) => {
          e.stopPropagation();
          toggleInline(false, false);
        }}
        onKeyDown={(e: KeyboardEvent) => {
          if (e.key !== "Enter" && e.key !== " " && e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          toggleInline(false, true);
        }}
      >
        {shown}
      </As>
    );
  }

  const interactive = cut && expand !== "none";
  const open = (fromKeyboard: boolean) => {
    setTipOpen(false);
    if (expand === "inline") toggleInline(true, fromKeyboard);
    else {
      setArmed(true);
      setPopOpen(true);
    }
  };
  const armOnInteract = () => {
    const el = elRef.current;
    if (el === null) return;
    const nowCut = isCut(el);
    if (nowCut !== cut) setCut(nowCut);
    if (nowCut && !armed) setArmed(true);
  };
  const clamp = lines > 1;
  const node = (
    <As
      ref={elRef}
      data-text="truncate"
      className={cx(clamp ? s.clamp : s.truncate, inline && s.inline, textClass(style), interactive && s.clickable, className)}
      style={clamp ? { WebkitLineClamp: lines } : undefined}
      onPointerEnter={!armed ? armOnInteract : undefined}
      onFocus={!armed ? armOnInteract : undefined}
      {...(interactive
        ? {
            tabIndex: 0,
            role: "button",
            "aria-label": children,
            "aria-haspopup": expand === "popover" ? ("dialog" as const) : undefined,
            "aria-expanded": expand === "popover" ? popOpen : false,
            onClick: (e: MouseEvent) => {
              e.stopPropagation();
              open(false);
            },
            onKeyDown: (e: KeyboardEvent) => {
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              e.stopPropagation();
              open(true);
            },
          }
        : {})}
    >
      {shown}
    </As>
  );

  // Text that fits, or hasn't been hovered/focused/clicked yet, stays the bare element: long tables and lists mount
  // zero Radix Tooltip/Popover roots until a user actually interacts with a cut cell.
  if (!cut || (!armed && !popOpen)) return node;

  const tipped = (
    <Tooltip content={shown} open={tipOpen} onOpenChange={(o) => setTipOpen(o && !popOpen && elRef.current !== null && isCut(elRef.current))}>
      {expand === "popover" && popOpen ? <PopoverAnchor asChild>{node}</PopoverAnchor> : node}
    </Tooltip>
  );
  if (expand !== "popover" || !popOpen) return tipped;

  return (
    <Popover open={popOpen} onOpenChange={setPopOpen}>
      {tipped}
      <PopoverContent
        align="start"
        onClick={(e) => e.stopPropagation()}
        onCloseAutoFocus={(e) => {
          // The anchor is not a Radix trigger, so return focus to the text ourselves.
          e.preventDefault();
          elRef.current?.focus();
        }}
      >
        <FullText text={children} style={style} />
      </PopoverContent>
    </Popover>
  );
});

function FullText({ text, style }: { text: string; style: TextStyleProps }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <div data-text="wrap" className={cx(s.text, s.pre, s.popoverText, textClass({ ...style, size: style.mono ? "sm" : "md" }))}>
        {style.mono ? text : <RefText text={text} inRow />}
      </div>
      <div className={s.popoverActions}>
        <Button
          variant="ghost"
          icon={<Copy />}
          onClick={() => {
            void copyText(text).then((ok) => {
              setCopied(ok);
              if (ok) window.setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </>
  );
}
