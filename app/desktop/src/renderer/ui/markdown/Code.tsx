import { Copy, Check, EyeOff, WrapText } from "lucide-react";
import { memo, useEffect, useState, type ReactNode } from "react";
import { blockText } from "../../../shared/blockText";
import { copyText } from "../lib/clipboard";
import { cx } from "../lib/cx";
import { Button } from "../primitives/Button";
import { ContextMenu, ContextMenuCopy } from "../primitives/ContextMenu";
import { Tooltip } from "../primitives/Tooltip";
import { Truncate } from "../text/Truncate";
import { cachedTokens, canHighlight, highlight, PLAIN, resolveLang, type CodeLang, type Tokens } from "./highlighter";
import { isListScrolling, onScrollIdle } from "../list/scrollState";
import s from "./Code.module.css";

/** Highlighted tokens for a block: plain text first, colours once the grammar is ready (same metrics, no shift). */
export function useTokens(code: string, lang: CodeLang | null): Tokens | undefined {
  const [done, setDone] = useState<{ code: string; lang: CodeLang; tokens: Tokens } | null>(null);
  useEffect(() => {
    if (!lang || !canHighlight(code) || cachedTokens(code, lang)) return;
    const signal = { aborted: false };
    // Defer uncached Shiki work until active scrolling settles (or one animation frame when idle) so blocks flashed
    // past during fast scroll never invoke the tokenizer or trigger mid-scroll re-renders.
    let raf = 0;
    let cancelIdle: (() => void) | undefined;
    const run = () => {
      raf = 0;
      if (signal.aborted) return;
      if (isListScrolling()) {
        cancelIdle = onScrollIdle(() => {
          cancelIdle = undefined;
          if (!signal.aborted) run();
        });
        return;
      }
      highlight(code, lang, signal).then(
        (tokens) => {
          if (!signal.aborted && tokens) setDone({ code, lang, tokens });
        },
        // An unknown grammar or a tokenizer failure leaves the block as plain text, which is still correct.
        () => undefined,
      );
    };
    if (isListScrolling()) {
      cancelIdle = onScrollIdle(() => {
        cancelIdle = undefined;
        if (!signal.aborted) run();
      });
    } else if (typeof requestAnimationFrame === "function") {
      raf = requestAnimationFrame(run);
    } else {
      run();
    }
    return () => {
      signal.aborted = true;
      if (raf !== 0) cancelAnimationFrame(raf);
      cancelIdle?.();
    };
  }, [code, lang]);
  if (!lang || !canHighlight(code)) return undefined;
  if (done && done.code === code && done.lang === lang) return done.tokens;
  return cachedTokens(code, lang);
}

/** A line's tokens, each in its colour; with `plain`, a token in that colour (the text's own, as a code block's is)
 * shows as bare text, with no element of its own. */
export function renderTokens(line: Tokens[number], plain?: string): ReactNode {
  return line.map((t, i) =>
    t.color === plain && !t.italic ? (
      t.content
    ) : (
      <span key={i} style={{ color: t.color, fontStyle: t.italic ? "italic" : undefined }}>
        {t.content}
      </span>
    ),
  );
}

export interface CodeProps {
  code: string;
  /** A fence tag or language name ("ts", "rust", "sh"); unknown means plain text. */
  lang?: string | null;
  /** A file name or caption for the header. */
  title?: string;
  /** Wrap long lines (default) or scroll them sideways. */
  wrap?: boolean;
  /** Hide the header (language, wrap and copy controls). */
  bare?: boolean;
  className?: string | undefined;
  /** What the block shows in place of `code`'s lines, as an approval's exact command with its marks; Copy copies `code`. */
  children?: ReactNode;
}

/** A block of machine text with syntax colours, a copy button and a wrap toggle; its right-click menu copies it too. */
export const Code = memo(function Code({ code, lang, title, wrap: initialWrap = true, bare, className, children }: CodeProps) {
  const grammar = resolveLang(lang);
  // Fences end in a newline; highlighting it would add an empty last line.
  const text = code.replace(/\n$/, "");
  const tokens = useTokens(text, grammar);
  const [wrap, setWrap] = useState(initialWrap);
  const [copied, setCopied] = useState(false);
  const lines = tokens ?? text.split("\n");

  return (
    <ContextMenu menu={() => <ContextMenuCopy text={text}>Copy code</ContextMenuCopy>}>
      <div className={cx(s.block, bare && s.noHead, className)}>
        {bare ? null : (
          <div className={s.head}>
            <span className={s.title}>
              <Truncate size="xs" tone="quiet">
                {title ?? lang ?? "text"}
              </Truncate>
            </span>
            <Tooltip content={wrap ? "Don't wrap lines" : "Wrap lines"}>
              <Button variant="quiet" iconOnly aria-label={wrap ? "Don't wrap lines" : "Wrap lines"} aria-pressed={wrap} onClick={() => setWrap((w) => !w)}>
                <WrapText />
              </Button>
            </Tooltip>
            <Tooltip content={copied ? "Copied" : "Copy"}>
              <Button
                variant="quiet"
                iconOnly
                aria-label="Copy code"
                onClick={() => {
                  void copyText(text).then((ok) => {
                    setCopied(ok);
                    if (ok) window.setTimeout(() => setCopied(false), 1500);
                  });
                }}
              >
                {copied ? <Check /> : <Copy />}
              </Button>
            </Tooltip>
          </div>
        )}
        <pre className={cx(s.pre, wrap ? s.wrap : s.nowrap)} data-text="code" tabIndex={wrap ? undefined : 0}>
          {/* Highlighted, the text's own tokens are bare text in this colour (renderTokens' `plain`). */}
          <code className={children === undefined && tokens !== undefined ? s.tokens : undefined}>
            {children ??
              lines.map((line, i) => (
                <span key={i} className={s.line}>
                  {typeof line === "string" ? line : renderTokens(line, PLAIN)}
                </span>
              ))}
          </code>
        </pre>
      </div>
    </ContextMenu>
  );
});

/** Inline machine text inside a sentence. */
export function InlineCode({ children }: { children: ReactNode }) {
  return (
    <code className={s.inline} data-text="code">
      {children}
    </code>
  );
}

/**
 * A lead's block that didn't show (it broke a limit, or this build can't draw it): its words as plain lines (a table's
 * rows, a chart's numbers, `blockText`), never its JSON; a small chip when it holds none or its JSON doesn't parse.
 * The lead hears which block and why; the right-click menu still copies what it wrote.
 */
export function Unshown({ code }: { code: string }) {
  const words = blockText(code);
  return (
    <ContextMenu menu={() => <ContextMenuCopy text={code.replace(/\n$/, "")}>Copy block</ContextMenuCopy>}>
      {words !== undefined ? (
        <div className={s.blockText} dir="auto" data-block-text="">
          {words}
        </div>
      ) : (
        <span className={s.unshown} role="note" data-unshown="">
          <EyeOff aria-hidden />
          Couldn't show this
        </span>
      )}
    </ContextMenu>
  );
}
