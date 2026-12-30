// A bubble's markdown (markdown.ts) as native text: code in monospace, links that open in the browser, lists with
// hanging bullets, tables that wrap their cells or scroll sideways. `ink` is the bubble's text color; on the accent,
// links are underlined in it rather than drawn in the link's blue. A bubble's words aren't selectable where they
// stand, as in Messages: holding one opens its menu, whose Select Text has them.
import * as Clipboard from "expo-clipboard";
import { LinearGradient } from "expo-linear-gradient";
import { DrawerBlock } from "./drawerGesture";
import { createContext, Fragment, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentRef, type ComponentType, type ReactNode } from "react";
import { Linking, PixelRatio, Pressable, ScrollView, StyleSheet, Text, View, type TextLayoutEvent, type TextStyle } from "react-native";
import { fenceView, parseInline, parseMarkdown, UNSHOWN, type Block, type Inline } from "../markdown";
import { chipRuns, type DraftChip } from "../modelChips";
import { splitMentions, type BubbleMention } from "../mentions";
import { bubble, fitKey, fitWidth, wordsMax } from "../bubble";
import { columnWidths, isNumeric, longestWord, measuredOf, roomNow, type Measured, type Sizes } from "../table";
import { mono, type Palette, shape, space, type, useTheme } from "../theme";
import { refContexts, refOf, type RefContext } from "../../../desktop/src/shared/refs";
import { blockText } from "../../../desktop/src/shared/blockText";
import { isReportBlockKind, type ReportBlockKind } from "../../../desktop/src/shared/reportBlocks/spec";
import { haptics } from "./haptics";
import { Icon } from "./Icon";
import { Name, Names } from "./Names";
import { useFontScale, usePaneWidth } from "./pane";
import { SkeletonBlock } from "./Skeleton";

/** Measured fitted widths for text bubbles: remounting a scrolled/cached bubble draws at its exact width on frame 1. */
const FITTED_MAX = 1000;
const fittedWidths = new Map<string, number>();
const rememberFitted = (key: string, width: number): void => {
  if (fittedWidths.size >= FITTED_MAX) {
    let drop = FITTED_MAX >> 2;
    for (const k of fittedWidths.keys()) {
      fittedWidths.delete(k);
      if (--drop <= 0) break;
    }
  }
  fittedWidths.set(key, width);
};

/**
 * `fit`: the words take only as wide as their longest line, as Messages' bubbles do, where a Text takes all the width it
 * may. Paragraphs and headings measure their lines once for each text, text size and width, then draw at that; other
 * blocks (a list, code) keep the whole width. Off while the text still streams in, so the bubble doesn't narrow and
 * widen with each word. Turning it on, a new text size or a new width (the iPhone Duo folded or opened) lays the words
 * out afresh at the whole width to measure them.
 * `ground`: the color under the words when they aren't in a bubble, for a wide table's edge fade. In a bubble (none
 * given), the fade is the bubble's fill, and a table scrolls out to the bubble's edges.
 * `holdsBlocks` (on unless a person wrote the words): a fleetd-block fence that reaches here didn't show (`fenceView`),
 * so it never draws as its JSON; a person's own fence is code they wrote.
 */
export const Markdown = memo(function Markdown({ text, ink, onAccent = false, fit = false, streaming = false, holdsBlocks = true, ground, chips, mentions, onMentionPress, weight }: { text: string; ink: string; /** Its paragraphs' weight: a question on its card. */ weight?: "500"; onAccent?: boolean; fit?: boolean; streaming?: boolean; holdsBlocks?: boolean; ground?: string; chips?: readonly DraftChip[] | undefined; mentions?: readonly BubbleMention[] | undefined; onMentionPress?: ((mention: BubbleMention) => void) | undefined }) {
  const t = useTheme();
  const blocks = useMemo(() => chips?.length ? [] : parseMarkdown(text), [text, chips]);
  const fits = fit && blocks.every((b) => b.t === "p" || b.t === "h");
  const fontScale = useFontScale();
  const room = usePaneWidth();
  const key = fits ? fitKey(fontScale, room, chips?.length ? JSON.stringify([text, chips]) : text) : "";
  const cachedWidth = fits ? fittedWidths.get(key) : undefined;
  const lines = useRef<{ key: string; widths: number[] }>({ key: "", widths: [] });
  const [fitted, setFitted] = useState<{ key: string; width: number } | undefined>(() => (cachedWidth === undefined ? undefined : { key, width: cachedWidth }));
  const knownWidth = cachedWidth ?? (fitted?.key === key ? fitted.width : undefined);
  const maxW = wordsMax(room);
  const measure = (i: number) => (e: TextLayoutEvent) => {
    if (fittedWidths.has(key)) return;
    const lineList = e.nativeEvent.lines;
    // Single-block single-line text already sizes tightly via Yoga: cache width without triggering a 2nd Fabric mount.
    if (blocks.length === 1 && lineList.length <= 1) {
      const w = fitWidth([lineList[0]?.width ?? 0], PixelRatio.get());
      rememberFitted(key, w);
      return;
    }
    if (lines.current.key !== key) lines.current = { key, widths: [] };
    const widths = lines.current.widths;
    let widest = 0;
    for (let j = 0; j < lineList.length; j++) {
      const lw = lineList[j]!.width;
      if (lw > widest) widest = lw;
    }
    widths[i] = widest;
    if (blocks.every((_, k) => widths[k] !== undefined)) {
      const w = fitWidth(widths, PixelRatio.get());
      rememberFitted(key, w);
      // Skip 2nd layout/mount pass when text already fills the bubble's max width.
      if (w < maxW - 1) setFitted({ key, width: w });
    }
  };
  const width = fits && knownWidth !== undefined && knownWidth < maxW - 1 ? knownWidth : undefined;
  const needMeasure = fits && knownWidth === undefined;
  const mentionCtx = useMemo(
    () => (mentions === undefined || mentions.length === 0 ? undefined : { mentions, onPress: onMentionPress }),
    [mentions, onMentionPress],
  );
  return (
    // A new key mounts the words again, so they lay out and report their lines: a change to onTextLayout alone doesn't.
    <MentionRenderContext.Provider value={mentionCtx}>
      <View key={fits ? `fit:${fitKey(fontScale, room, "")}` : "whole"} style={[styles.blocks, width !== undefined && { width }]}>
        {chips?.length ? (
          <Text style={{ fontSize: bubble.fontSize, lineHeight: bubble.lineHeight, color: ink }} onTextLayout={needMeasure ? measure(0) : undefined}>
            {chipRuns(text, chips).map((run, index) => run.chip ? (
              <View key={index} style={[styles.mentionChip, { backgroundColor: onAccent ? "rgba(255,255,255,0.15)" : t.accentSoft, borderColor: onAccent ? "rgba(255,255,255,0.42)" : t.accent }]}>
                <Text style={[styles.mentionLabel, { color: ink }]}>{run.text}</Text>
              </View>
            ) : <Inlines key={index} nodes={parseInline(run.text)} t={t} ink={ink} onAccent={onAccent} />)}
          </Text>
        ) : blocks.map((b, i) => (
          <BlockView key={i} block={b} t={t} ink={ink} onAccent={onAccent} streaming={streaming} holdsBlocks={holdsBlocks} ground={ground} weight={weight} onLines={needMeasure ? measure(i) : undefined} />
        ))}
      </View>
    </MentionRenderContext.Provider>
  );
});

const BlockView = memo(function BlockView({ block, t, ink, onAccent, streaming = false, holdsBlocks = true, ground, weight, onLines }: { block: Block; weight?: "500" | undefined; t: Palette; ink: string; onAccent: boolean; streaming?: boolean; holdsBlocks?: boolean; ground?: string | undefined; onLines?: ((e: TextLayoutEvent) => void) | undefined }) {
  const Rich = useContext(ReportBlocks);
  const codeFill = onAccent ? "rgba(255,255,255,0.18)" : t.fillQuiet;
  // Messages' body type (../bubble.ts). No letter spacing of our own: iOS tracks the system font itself, as Messages' does.
  const base: TextStyle = { fontSize: bubble.fontSize, lineHeight: bubble.lineHeight, color: ink, ...(weight === undefined ? {} : { fontWeight: weight }) };
  switch (block.t) {
    case "p":
      return (
        <Text style={base} onTextLayout={onLines}>
          <Inlines nodes={block.inline} t={t} ink={ink} onAccent={onAccent} />
        </Text>
      );
    case "h":
      return (
        <Text style={[base, block.level <= 2 ? type.title3 : type.headline, { color: ink }]} accessibilityRole="header" onTextLayout={onLines}>
          <Inlines nodes={block.inline} t={t} ink={ink} onAccent={onAccent} />
        </Text>
      );
    case "code":
      switch (fenceView(block, { streaming, blocks: holdsBlocks })) {
        case "pending":
          return <SkeletonBlock width={220} height={96} radius={shape.block} />;
        case "words":
          return (
            <Text style={base} onTextLayout={onLines}>
              {blockText(block.text)}
            </Text>
          );
        case "unshown":
          return (
            <View style={styles.unshown} accessibilityRole="text" accessibilityLabel={UNSHOWN}>
              <Icon name="block" size={14} color={ink} />
              <Text style={[type.footnote, { color: ink }]}>{UNSHOWN}</Text>
            </View>
          );
        case "code": {
          const code = <CodeBlock text={block.text} lang={block.lang} ink={ink} fill={codeFill} />;
          const lang = block.lang?.toLowerCase();
          return Rich !== undefined && isReportBlockKind(lang) ? <Rich kind={lang} source={block.text} ground={ground ?? t.bg} code={code} /> : code;
        }
      }
      break;
    case "quote":
      return (
        <View style={[styles.quote, { borderLeftColor: onAccent ? "rgba(255,255,255,0.5)" : t.tertiary }]}>
          {block.blocks.map((b, i) => (
            <BlockView key={i} block={b} t={t} ink={ink} onAccent={onAccent} streaming={streaming} holdsBlocks={holdsBlocks} ground={ground} />
          ))}
        </View>
      );
    case "list":
      return (
        <View style={styles.list}>
          {block.items.map((item, i) => (
            <View key={i} style={styles.item}>
              <Text style={[base, styles.marker]}>{block.ordered ? `${String(block.start + i)}.` : "•"}</Text>
              <Text style={[base, styles.itemText]}>
                <Inlines nodes={item} t={t} ink={ink} onAccent={onAccent} />
              </Text>
            </View>
          ))}
        </View>
      );
    case "hr":
      return <View style={[styles.rule, { backgroundColor: onAccent ? "rgba(255,255,255,0.4)" : t.separator }]} />;
    case "table":
      return <Grid header={block.header} rows={block.rows} ink={ink} onAccent={onAccent} rule={onAccent ? "rgba(255,255,255,0.3)" : t.separator} ground={ground ?? (onAccent ? t.accentFill : t.bubble)} bleed={ground === undefined ? bubble.padX : 0} settled={!streaming} />;
  }
});

/**
 * Fenced code: its language and a Copy button over it, and a tap anywhere on it copies it, as chat apps' code blocks.
 * Wrapped, not scrolled sideways: in a sideways ScrollView, iOS lays the text out far taller than its lines.
 */
function CodeBlock({ text, lang, ink, fill }: { text: string; lang: string | undefined; ink: string; fill: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () => {
    void Clipboard.setStringAsync(text);
    haptics.success();
    setCopied(true);
  };
  const label = lang === undefined || lang === "" ? "Code" : lang;
  return (
    <Pressable onPress={copy} accessibilityRole="button" accessibilityLabel={`${label}: ${text}`} accessibilityHint="Copies the code">
      {({ pressed }) => (
        <View style={[styles.codeBlock, { backgroundColor: fill }, pressed && styles.codePressed]}>
          <View style={styles.codeHead}>
            <Text style={[type.caption, styles.codeLang, { color: ink }]}>{label}</Text>
            <View style={styles.copy}>
              <Icon name={copied ? "done" : "copy"} size={12} color={ink} weight="semibold" />
              <Text style={[type.caption, styles.codeLang, { color: ink }]}>{copied ? "Copied" : "Copy"}</Text>
            </View>
          </View>
          <Text style={[styles.code, { color: ink }]}>{text}</Text>
        </View>
      )}
    </Pressable>
  );
}

/** A table's rule between columns, and its edge fade's width where it is clipped. */
const GAP = space.md;
const FADE = 40;

/** Tables measured, by their cells, text size and screen width: one laid out again (a list's row remounting) draws at once. */
const LAID_MAX = 500;
const laidOut = new Map<string, { columns: Measured[]; room: number }>();

const inlineTextKey = (nodes: readonly Inline[]): string => {
  let out = "";
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (n.t === "text" || n.t === "person") out += n.text;
    else if (n.t === "code") out += `\`${n.text}\``;
    else out += `${n.t}(${inlineTextKey(n.children)})`;
  }
  return out;
};

const gridKey = (fontScale: number, screen: number, header: ReadonlyArray<readonly Inline[]>, rows: ReadonlyArray<ReadonlyArray<readonly Inline[]>>): string => {
  let out = `${String(fontScale)}:${String(screen)}:`;
  for (let c = 0; c < header.length; c++) out += `${inlineTextKey(header[c]!)}\x1f`;
  for (let r = 0; r < rows.length; r++) {
    out += "\x1e";
    const row = rows[r]!;
    for (let c = 0; c < row.length; c++) out += `${inlineTextKey(row[c]!)}\x1f`;
  }
  return out;
};

/**
 * A table: the desktop's table block, laid out in table.ts. First its cells draw on one line each, column by column, as
 * wide as they are, and each column and its longest word report their widths; then the rows draw at the widths that
 * fit the room, long cells wrapping, every row's cells side by side so a wrapped cell keeps its row together. A table
 * that still doesn't fit scrolls sideways, out to the edges of what holds it (`bleed`, its padding), and fades into its
 * `ground` on the side with more. Locked to its direction, so a vertical swipe on it still scrolls the chat. While
 * `settled` is off (the words still stream in), it stays on one line, scrolling, so it doesn't reflow with each row.
 */
export function Grid({
  header,
  rows,
  ink,
  rule,
  onAccent = false,
  ground,
  bleed,
  settled = true,
}: {
  header: ReadonlyArray<readonly Inline[]>;
  rows: ReadonlyArray<ReadonlyArray<readonly Inline[]>>;
  ink: string;
  rule: string;
  onAccent?: boolean;
  ground: string;
  bleed: number;
  settled?: boolean;
}) {
  const t = useTheme();
  const fontScale = useFontScale();
  const screen = usePaneWidth();
  const key = useMemo(() => (settled ? gridKey(fontScale, screen, header, rows) : ""), [settled, fontScale, screen, header, rows]);
  const columns = useMemo(() => header.map((h, c) => ({ cells: rows.map((r) => r[c] ?? []), head: longestWord([h]), word: longestWord(rows.map((r) => r[c] ?? [])) })), [header, rows]);
  const numeric = useMemo(() => columns.map((c) => isNumeric(c.cells)), [columns]);
  // The room this table draws in: a report, a card and a bubble give the same cells different ones.
  const [fit, setFit] = useState({ key: "", room: 0 });
  const [edges, setEdges] = useState({ left: false, right: true });
  // The latest of each: a view reports its size only when it changes, so a row streaming in that leaves a column as
  // wide as it was reports nothing for it.
  const sizes = useRef<Sizes>({ natural: [], head: [], word: [] });
  const laid = settled ? laidOut.get(key) : undefined;
  if (laid !== undefined && fit.key !== key) setFit({ key, room: laid.room });
  const finish = () => {
    if (!settled) return;
    const measured = measuredOf(sizes.current, numeric);
    if (measured === undefined) return;
    if (laidOut.size >= LAID_MAX) {
      let drop = LAID_MAX >> 2;
      for (const k of laidOut.keys()) {
        laidOut.delete(k);
        if (--drop <= 0) break;
      }
    }
    laidOut.set(key, measured);
    setFit({ key, room: measured.room });
  };
  const take = (put: (s: typeof sizes.current) => void) => {
    put(sizes.current);
    finish();
  };
  // Settling reports no sizes: the words stopped streaming in, and the table already drew.
  useEffect(() => finish(), [settled, key]);
  // The drawn table took the measuring rows' place: the next ones, for another width, report everything again. Not a
  // moment sooner, as rows still there report nothing twice: the width changes again while iOS turns the screen.
  const drawn = laid !== undefined;
  useEffect(() => {
    if (drawn) sizes.current = { natural: [], head: [], word: [] };
  }, [drawn]);
  const table = useRef<ComponentRef<typeof View>>(null);
  const refit = (width: number) => {
    if (laid === undefined) return;
    const room = roomNow(laid.columns, fit.room, width - 2 * bleed, GAP);
    if (room === fit.room) return;
    laidOut.set(key, { columns: laid.columns, room });
    setFit({ key, room });
  };
  // A table already drawn that takes another width's saved room reads its own: iOS reports a view's size only when it
  // changes, and a bubble can be as wide in both.
  useLayoutEffect(() => {
    const width = table.current?.offsetWidth ?? 0;
    if (width > 0) refit(width);
  }, [key]);
  if (header.length === 0) return null;
  const cellStyle = (c: number) => [type.footnote, styles.cell, { color: ink }, numeric[c] === true && styles.num];
  const inline = (nodes: readonly Inline[]) => <Inlines nodes={nodes} t={t} ink={ink} onAccent={onAccent} small />;

  if (laid === undefined)
    return (
      <View key="measure" style={{ marginHorizontal: -bleed }} onLayout={(e) => take((s) => (s.room = e.nativeEvent.layout.width - 2 * bleed))}>
        <ScrollView horizontal directionalLockEnabled scrollsToTop={false} showsHorizontalScrollIndicator={false} style={styles.sideways} contentContainerStyle={{ paddingHorizontal: bleed }}>
          <View style={styles.columns}>
            {columns.map((col, c) => {
              const last = c === header.length - 1;
              const pad = last ? null : { paddingRight: GAP };
              return (
                <View key={c} onLayout={(e) => take((s) => (s.natural[c] = e.nativeEvent.layout.width - (last ? 0 : GAP)))}>
                  <Text style={[cellStyle(c), styles.head, styles.ruled, pad, { borderBottomColor: rule }]}>{inline(header[c] ?? [])}</Text>
                  {col.cells.map((cell, row) => (
                    <Text key={row} style={[cellStyle(c), styles.ruled, pad, { borderBottomColor: row === rows.length - 1 ? "transparent" : rule }]}>
                      {inline(cell)}
                    </Text>
                  ))}
                  <View style={styles.measure} onLayout={(e) => take((s) => (s.head[c] = e.nativeEvent.layout.width))}>
                    <Text style={[type.footnote, styles.head, col.head.code && styles.cellCode]}>{col.head.text}</Text>
                  </View>
                  <View style={styles.measure} onLayout={(e) => take((s) => (s.word[c] = e.nativeEvent.layout.width))}>
                    <Text style={[type.footnote, col.word.code && styles.cellCode]}>{col.word.text}</Text>
                  </View>
                </View>
              );
            })}
          </View>
        </ScrollView>
      </View>
    );

  const { widths, scrolls } = columnWidths(laid.columns, fit.room, GAP);
  const line = (cells: ReadonlyArray<readonly Inline[]>, head: boolean, border: string, i: number) => (
    <View key={i} style={[styles.row, { borderBottomColor: border }]}>
      {widths.map((w, c) => (
        <Text key={c} style={[cellStyle(c), head && styles.head, { width: w }, c < widths.length - 1 && { marginRight: GAP }]} selectable={!head}>
          {inline(cells[c] ?? [])}
        </Text>
      ))}
    </View>
  );
  const content = (
    <View style={scrolls ? undefined : { paddingHorizontal: bleed }}>
      {line(header, true, rule, -1)}
      {rows.map((r, i) => line(r, false, i === rows.length - 1 ? "transparent" : rule, i))}
    </View>
  );
  // Skip allocating a nested native UIScrollView / HorizontalScrollView when all columns fit inside the bubble.
  if (!scrolls) {
    return (
      <View key="laid" ref={table} style={{ marginHorizontal: -bleed }} onLayout={(e) => refit(e.nativeEvent.layout.width)}>
        {content}
      </View>
    );
  }
  const clear = clearOf(ground);
  return (
    <View key="laid" ref={table} style={{ marginHorizontal: -bleed }} onLayout={(e) => refit(e.nativeEvent.layout.width)}>
      <DrawerBlock active={edges.left} nativeScroll>
        <ScrollView
          horizontal
          directionalLockEnabled
          bounces={edges.left}
          scrollsToTop={false}
          showsHorizontalScrollIndicator={false}
          scrollEventThrottle={16}
          onScroll={(e) => {
            const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
            const next = { left: contentOffset.x > 1, right: contentOffset.x + layoutMeasurement.width < contentSize.width - 1 };
            if (next.left !== edges.left || next.right !== edges.right) setEdges(next);
          }}
          style={styles.sideways}
          contentContainerStyle={{ paddingHorizontal: bleed }}
        >
          {content}
        </ScrollView>
      </DrawerBlock>
      {edges.left ? <LinearGradient pointerEvents="none" start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} colors={[ground, clear]} style={[styles.fade, styles.fadeLeft]} /> : null}
      {edges.right ? <LinearGradient pointerEvents="none" start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} colors={[clear, ground]} style={[styles.fade, styles.fadeRight]} /> : null}
    </View>
  );
}

/** A color at no opacity, for a fade into it: a fade to plain "transparent" (clear black) greys on the way. */
const clearOf = (color: string): string => {
  const hex = /^#([0-9a-f]{6})$/iu.exec(color)?.[1];
  if (hex !== undefined) {
    const n = Number.parseInt(hex, 16);
    return `rgba(${String((n >> 16) & 255)},${String((n >> 8) & 255)},${String(n & 255)},0)`;
  }
  return color.replace(/^rgba\(([^,]+),([^,]+),([^,]+),[^)]+\)$/u, "rgba($1,$2,$3,0)");
};

/**
 * Draws a report's rich blocks (```chart, ```stats, ```heatmap, ```diagram, ```checks): a report provides it
 * (ui/report/ReportBlock), so only a report draws them, and elsewhere such a fence is the code it is.
 */
export const ReportBlocks = createContext<ComponentType<{ kind: ReportBlockKind; source: string; ground: string; code: ReactNode }> | undefined>(undefined);

/** Opens an artifact link's artifact (`artifact:<name>[@<version>]`): the chat it is in provides it; elsewhere such a link reads as its words. */
export const ArtifactLinks = createContext<((url: string) => boolean) | undefined>(undefined);

/** Structured mentions for the current bubble, so `@Name` tokens render inline as neutral mention chips. */
const MentionRenderContext = createContext<{ readonly mentions: readonly BubbleMention[]; readonly onPress?: ((mention: BubbleMention) => void) | undefined } | undefined>(undefined);

function MentionText({ text, context, t, ink, onAccent, plain, small = false }: { text: string; context?: RefContext | undefined; t: Palette; ink: string; onAccent: boolean; plain: boolean; small?: boolean }) {
  const ctx = useContext(MentionRenderContext);
  if (ctx === undefined || ctx.mentions.length === 0 || !text.includes("@")) {
    return plain ? <>{text}</> : <Names text={text} context={context} />;
  }
  const runs = splitMentions(text, ctx.mentions);
  const contexts = context && refContexts(runs.map((r) => r.text), context);
  return (
    <>
      {runs.map((r, i) => {
        if (r.t === "text") return plain ? <Fragment key={i}>{r.text}</Fragment> : <Names key={i} text={r.text} context={contexts?.[i]} />;
        const self = r.mention.self === true;
        // Rounded inline chip matching the desktop's neutral pill: subtle translucent white on the dark sent bubble,
        // calm hairline neutral tint on incoming bubbles, a step stronger when mentioning you.
        const fill = onAccent
          ? self
            ? "rgba(255,255,255,0.22)"
            : "rgba(255,255,255,0.14)"
          : t.dark
            ? self
              ? "rgba(255,255,255,0.16)"
              : "rgba(255,255,255,0.10)"
            : self
              ? "rgba(15,23,32,0.10)"
              : "rgba(15,23,32,0.06)";
        const border = onAccent
          ? self
            ? "rgba(255,255,255,0.34)"
            : "rgba(255,255,255,0.22)"
          : t.dark
            ? self
              ? "rgba(255,255,255,0.28)"
              : "rgba(255,255,255,0.18)"
            : self
              ? "rgba(15,23,32,0.22)"
              : "rgba(15,23,32,0.14)";
        const pressable = r.mention.kind === "bot" && r.mention.chatKey !== undefined && ctx.onPress !== undefined;
        const label = (
          <Text style={[small ? styles.mentionLabelSmall : styles.mentionLabel, self && styles.mentionSelf, { color: ink }]} numberOfLines={1}>
            {r.text}
          </Text>
        );
        const chipStyle = [small ? styles.mentionChipSmall : styles.mentionChip, { backgroundColor: fill, borderColor: border }];
        if (pressable) {
          return (
            <Pressable
              key={i}
              accessibilityRole="link"
              accessibilityLabel={`Open ${r.mention.label}`}
              onPress={() => ctx.onPress?.(r.mention)}
              style={({ pressed }) => [...chipStyle, pressed && styles.codePressed]}
            >
              {label}
            </Pressable>
          );
        }
        return (
          <View key={i} style={chipStyle}>
            {label}
          </View>
        );
      })}
    </>
  );
}

const emphasis = (n: Inline) => "children" in n && n.t !== "link";
const inlineWords = (n: Inline): string => n.t === "text" ? n.text : emphasis(n) ? n.children.map(inlineWords).join("") : "\n";

/** `small`: in a table's cell, its code a step smaller to sit in the cell's smaller type, and kept on one line. */
function Inlines({ nodes, context, t, ink, onAccent, small = false }: { nodes: readonly Inline[]; context?: RefContext | undefined; t: Palette; ink: string; onAccent: boolean; small?: boolean }) {
  const openArtifact = useContext(ArtifactLinks);
  const contexts = context !== undefined || nodes.some(emphasis) ? refContexts(nodes.map(inlineWords), context) : undefined;
  return (
    <>
      {nodes.map((n, i) => {
        switch (n.t) {
          case "text":
            // fleetd's ids in the words by name (Names): an agent's or an order's title, plus structured @ mentions.
            return <MentionText key={i} text={n.text} context={contexts?.[i]} t={t} ink={ink} onAccent={onAccent} plain={false} small={small} />;
          case "person":
            // A person's name as written: "Check T6168" names no agent, while structured @ mentions still render as chips.
            return <MentionText key={i} text={n.text} t={t} ink={ink} onAccent={onAccent} plain small={small} />;
          case "code": {
            const kind = refOf(n.text);
            if (kind === "agent" || kind === "order") return <Name key={i} of={{ id: n.text.trim(), kind }} />;
            return (
              <Text key={i} style={[styles.inlineCode, small && styles.cellCode, { backgroundColor: onAccent ? "rgba(255,255,255,0.18)" : t.fillQuiet }]}>
                {small ? n.text.replace(/ /gu, "\u00A0") : n.text}
              </Text>
            );
          }
          case "strong":
            return (
              <Text key={i} style={styles.strong}>
                <Inlines nodes={n.children} context={contexts?.[i]} t={t} ink={ink} onAccent={onAccent} small={small} />
              </Text>
            );
          case "em":
            return (
              <Text key={i} style={styles.em}>
                <Inlines nodes={n.children} context={contexts?.[i]} t={t} ink={ink} onAccent={onAccent} small={small} />
              </Text>
            );
          case "del":
            return (
              <Text key={i} style={styles.del}>
                <Inlines nodes={n.children} context={contexts?.[i]} t={t} ink={ink} onAccent={onAccent} small={small} />
              </Text>
            );
          case "link":
            if (n.url.startsWith("artifact:") && openArtifact === undefined) return <Inlines key={i} nodes={n.children} t={t} ink={ink} onAccent={onAccent} small={small} />;
            return (
              <Text
                key={i}
                accessibilityRole="link"
                onPress={() => {
                  if (n.url.startsWith("artifact:")) openArtifact?.(n.url);
                  else void Linking.openURL(n.url);
                }}
                style={onAccent ? styles.underline : [styles.underline, { color: t.link }]}
              >
                <Inlines nodes={n.children} t={t} ink={ink} onAccent={onAccent} small={small} />
              </Text>
            );
        }
      })}
    </>
  );
}

const styles = StyleSheet.create({
  blocks: { gap: 10 },
  code: { fontFamily: mono, fontSize: 14, lineHeight: 20 },
  codeBlock: { borderRadius: shape.block, borderCurve: "continuous", paddingHorizontal: 12, paddingTop: 8, paddingBottom: 10, gap: 6 },
  unshown: { flexDirection: "row", alignItems: "center", gap: 6, opacity: 0.7 },
  codePressed: { opacity: 0.7 },
  codeHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm },
  codeLang: { fontWeight: "600", opacity: 0.6 },
  copy: { flexDirection: "row", alignItems: "center", gap: 4 },
  inlineCode: { fontFamily: mono, fontSize: 15 },
  quote: { borderLeftWidth: 3, paddingLeft: 10, gap: space.xs },
  list: { gap: 4 },
  item: { flexDirection: "row", gap: 6 },
  marker: { minWidth: 14 },
  // Shrinks to fit, but keeps its width: the bubble sizes to its longest line, as iMessage's does.
  itemText: { flexShrink: 1 },
  // Not grown: a sideways ScrollView fills the height it's given, which in a bubble is far too much.
  sideways: { flexGrow: 0 },
  rule: { height: StyleSheet.hairlineWidth, marginVertical: space.xs },
  strong: { fontWeight: "600" },
  mentionChip: {
    borderRadius: shape.tag,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 5,
    paddingVertical: 1,
    transform: [{ translateY: 3.5 }],
  },
  mentionChipSmall: {
    borderRadius: shape.tag,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 4,
    paddingVertical: 0.5,
    transform: [{ translateY: 2.5 }],
  },
  mentionLabel: { fontSize: 16, lineHeight: 20, fontWeight: "600" },
  mentionLabelSmall: { fontSize: 12, lineHeight: 16, fontWeight: "600" },
  mentionSelf: { fontWeight: "700" },
  em: { fontStyle: "italic" },
  del: { textDecorationLine: "line-through" },
  underline: { textDecorationLine: "underline" },
  columns: { flexDirection: "row" },
  row: { flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth },
    cell: { paddingVertical: 6 },
  // The measuring pass's cells draw their own rule, so it runs on under the gap to the next column.
  ruled: { borderBottomWidth: StyleSheet.hairlineWidth },
  head: { fontWeight: "600" },
  // Numbers right-aligned, their figures one width, as the desktop's.
  num: { textAlign: "right", fontVariant: ["tabular-nums"] },
  cellCode: { fontFamily: mono, fontSize: 12 },
  // A word measured on its own: no height, and only as wide as it is.
  measure: { height: 0, overflow: "hidden", alignSelf: "flex-start" },
  fade: { position: "absolute", top: 0, bottom: 0, width: FADE },
  fadeLeft: { left: 0 },
  fadeRight: { right: 0 },
});
