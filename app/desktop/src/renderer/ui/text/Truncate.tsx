import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ElementType,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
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

const TIP_DELAY_MS = 500;
const TIP_SKIP_MS = 300;
let lastTipClosedAt = 0;

/**
 * Portalled Radix Tooltip anchored to a fixed box at the text's rect, mounted only while a tooltip is actually open.
 * That keeps zero idle Radix Tooltip/Popper roots across long lists while the text element itself stays permanently
 * mounted (so Tab focus, text selection, and ResizeObserver subscriptions are never dropped by a wrapper swap).
 */
function FloatingTip({
  rect,
  anchorRef,
  content,
  onClose,
}: {
  rect: DOMRect;
  anchorRef: RefObject<HTMLElement | null>;
  content: ReactNode;
  onClose: () => void;
}) {
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    const onScroll = (e: Event) => {
      const anchor = anchorRef.current;
      if (anchor !== null && e.target instanceof Node && e.target.contains(anchor)) onCloseRef.current();
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", onScroll, { capture: true });
  }, [anchorRef]);

  return createPortal(
    <Tooltip
      content={content}
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <span
        aria-hidden
        tabIndex={-1}
        style={{
          position: "fixed",
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
          pointerEvents: "none",
        }}
      />
    </Tooltip>,
    document.body,
  );
}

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
  const [expanded, setExpanded] = useState(false);
  const [tipRect, setTipRect] = useState<DOMRect | null>(null);
  const [popOpen, setPopOpen] = useState(false);
  const refocus = useRef(false);
  const hoverTimer = useRef(0);
  const pointerDown = useRef(false);
  const clearDownRef = useRef<(() => void) | null>(null);
  const suppressFocusTip = useRef(false);
  const popOpenRef = useRef(popOpen);

  useLayoutEffect(() => {
    popOpenRef.current = popOpen;
  });

  const clearHover = () => {
    if (hoverTimer.current !== 0) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = 0;
    }
  };

  const closeTip = () => {
    clearHover();
    setTipRect((prev) => {
      if (prev !== null) lastTipClosedAt = Date.now();
      return null;
    });
  };

  useEffect(() => {
    return () => {
      clearHover();
      if (clearDownRef.current !== null) {
        document.removeEventListener("pointerup", clearDownRef.current);
        clearDownRef.current = null;
      }
    };
  }, []);

  useLayoutEffect(() => {
    const el = elRef.current;
    if (!el?.isConnected) return;
    if (refocus.current) {
      refocus.current = false;
      suppressFocusTip.current = true;
      el.focus();
      suppressFocusTip.current = false;
    }
    // When `expand === "none"`, truncation has no keyboard/click affordance — only a hover tooltip, so skip eager
    // ResizeObserver registration across hundreds of list rows and measure lazily on pointer enter.
    if (expanded || expand === "none") return;
    // Measured by the observer's first report, which comes once the page has laid out: measuring here would make the
    // browser lay out the page for each list that mounts (60 rows of ⌘K, every sidebar row), before it paints. The
    // ellipsis is CSS's, so the text looks the same meanwhile; only its tooltip waits for that report.
    return observeSize(el, () => {
      const next = isCut(el);
      setCut(next);
      if (!next) {
        clearHover();
        setTipRect(null);
        setPopOpen(false);
      }
    });
  }, [children, lines, expanded, expand, As]);

  // fleetd's ids in its words show as their names (RefText); code (mono) is shown as written.
  const shown = style.mono === true ? children : <RefText text={children} inRow />;

  const toggleInline = (next: boolean, fromKeyboard: boolean) => {
    refocus.current = fromKeyboard;
    setExpanded(next);
  };

  if (expanded) {
    return (
      <>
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
      </>
    );
  }

  const interactive = cut && expand !== "none";
  const open = (fromKeyboard: boolean) => {
    closeTip();
    if (expand === "inline") toggleInline(true, fromKeyboard);
    else setPopOpen(true);
  };
  const handlePointerEnter = (e: PointerEvent) => {
    if (e.pointerType === "touch") return;
    const el = elRef.current;
    if (el === null || popOpenRef.current || !isCut(el)) return;
    clearHover();
    if (Date.now() - lastTipClosedAt < TIP_SKIP_MS) {
      setTipRect(el.getBoundingClientRect());
      return;
    }
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = 0;
      const cur = elRef.current;
      if (cur !== null && cur.isConnected && !popOpenRef.current && isCut(cur)) {
        setTipRect(cur.getBoundingClientRect());
      }
    }, TIP_DELAY_MS);
  };
  const handlePointerDown = () => {
    closeTip();
    pointerDown.current = true;
    if (clearDownRef.current !== null) document.removeEventListener("pointerup", clearDownRef.current);
    const clearDown = () => {
      pointerDown.current = false;
      clearDownRef.current = null;
    };
    clearDownRef.current = clearDown;
    document.addEventListener("pointerup", clearDown, { once: true });
  };
  const handleFocus = () => {
    if (pointerDown.current || suppressFocusTip.current || popOpenRef.current) return;
    const el = elRef.current;
    if (el !== null && isCut(el)) setTipRect(el.getBoundingClientRect());
  };
  const clamp = lines > 1;

  // The text element stays permanently at child index 0 while the Tooltip (portalled) and Popover (virtual-anchored)
  // mount only while open, so long tables and lists keep zero idle Radix roots and never swap or unfocus the text node.
  return (
    <>
      <As
        ref={elRef}
        data-text="truncate"
        className={cx(clamp ? s.clamp : s.truncate, inline && s.inline, textClass(style), interactive && s.clickable, className)}
        style={clamp ? { WebkitLineClamp: lines } : undefined}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={closeTip}
        onPointerDown={handlePointerDown}
        onFocus={interactive ? handleFocus : undefined}
        onBlur={interactive ? closeTip : undefined}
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
      {tipRect !== null ? <FloatingTip rect={tipRect} anchorRef={elRef} content={shown} onClose={closeTip} /> : null}
      {expand === "popover" && popOpen ? (
        <Popover open={popOpen} onOpenChange={setPopOpen}>
          <PopoverAnchor virtualRef={elRef} />
          <PopoverContent
            align="start"
            onClick={(e) => e.stopPropagation()}
            onEscapeKeyDown={() => {
              suppressFocusTip.current = true;
              elRef.current?.focus();
              suppressFocusTip.current = false;
            }}
            onCloseAutoFocus={(e) => {
              // The anchor is not a Radix trigger, so return focus to the text ourselves.
              e.preventDefault();
              if (document.activeElement === null || document.activeElement === document.body) {
                suppressFocusTip.current = true;
                elRef.current?.focus();
                suppressFocusTip.current = false;
              }
            }}
          >
            <FullText text={children} style={style} />
          </PopoverContent>
        </Popover>
      ) : null}
    </>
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
