// The top of a bot's Info page and its live rows: its name large with the bot beside it, what it does now, and how
// busy it is (merged this week, orders open, its last two weeks of merges as bars). Every number keeps its place as it
// changes (each in a column of its own, the new one rising in as the old rises out), and the first frame is what was
// last read.
import { memo, useEffect, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { paintOf, type BotState, type ProjectSummary, type PrRow } from "../../desktop";
import type { GlyphState } from "../../glyph";
import { shape, space, type, useTheme } from "../../theme";
import { Avatar } from "../../ui/Avatar";
import { Icon } from "../../ui/Icon";
import { dur, ease, PRESSED_OPACITY, swapIn, swapOut, useReduceMotion } from "../../ui/motion";
import { StateGlyph } from "../../ui/StateGlyph";
import { figuresOf, type AgentLine, type Glance } from "./model";

const DIGITS = { fontVariant: ["tabular-nums" as const] };
/** SF Rounded, for the page's big numbers: soft as the beings are. */
const ROUNDED = { fontFamily: "ui-rounded" };

/** The bot's state in a few words, with how many agents work for it. */
export const liveWords = (state: BotState | undefined, working: number): string => {
  const agents = `${String(working)} ${working === 1 ? "agent" : "agents"}`;
  switch (state) {
    case "needs":
      return "Needs you";
    case "error":
      return "Stopped";
    case "asleep":
      return "Asleep";
    case "waking":
      return "Waking up";
    case "thinking":
    case "working":
      return working > 0 ? `Working with ${agents}` : state === "thinking" ? "Thinking" : "Working";
    default:
      return working > 0 ? `${agents} working` : "Idle";
  }
};

const glyphOf = (state: BotState | undefined, working: number): GlyphState =>
  state === "needs" ? "waiting" : state === "error" ? "failed" : state === "thinking" && working === 0 ? "thinking" : state === "working" || state === "thinking" || working > 0 ? "working" : "paused";

const agentGlyph = (state: AgentLine["state"]): GlyphState =>
  state === "working" || state === "starting" ? "working" : state === "waiting" ? "waiting" : state === "stalled" || state === "failed" ? "failed" : state === "queued" ? "queued" : state === "done" ? "done" : "paused";

/** A number that keeps its place as it changes: the new one rises in as the old one rises out. */
const Count = memo(function Count({ value, style }: { value: number; style: object }) {
  const reduce = useReduceMotion();
  return (
    <View style={styles.count}>
      <Animated.Text key={value} entering={swapIn(reduce)} exiting={swapOut(reduce)} style={[style, DIGITS]}>
        {String(value)}
      </Animated.Text>
    </View>
  );
});

/** The line under the bot's name: its glyph and its state in words, swapped in place as it changes. */
function LiveLine({ state, working, stopped }: { state: BotState | undefined; working: number; stopped: string | undefined }) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const words = stopped === undefined ? liveWords(state, working) : `Stopped: ${stopped}`;
  return (
    <View style={styles.live}>
      <StateGlyph state={glyphOf(state, working)} />
      <Animated.Text key={words} entering={swapIn(reduce)} exiting={swapOut(reduce)} style={[type.subhead, styles.liveWords, { color: t.secondary }]} numberOfLines={stopped === undefined ? 1 : 3}>
        {words}
      </Animated.Text>
    </View>
  );
}

const Tap = ({ onPress, children, label }: { onPress: (() => void) | undefined; children: ReactNode; label: string }) => (
  <Pressable
    disabled={onPress === undefined}
    onPress={onPress}
    accessibilityRole={onPress === undefined ? "image" : "button"}
    accessibilityLabel={onPress === undefined ? label : "Edit icon"}
    style={({ pressed }) => pressed && { opacity: PRESSED_OPACITY }}
  >
    {children}
  </Pressable>
);

/** Its name large on the left with the bot beside it, then what there is to count: its numbers, and its merges a day over
 * two weeks, as bars. A bot that merged nothing shows neither. */
export const Hero = memo(function Hero({ project: p, state, stopped, glance, days, onBot }: {
  project: ProjectSummary;
  state: BotState | undefined;
  /** Why it is stopped until a person acts on its model's account. */
  stopped: string | undefined;
  glance: Glance;
  /** Merges a day, the last two weeks, today last. */
  days: readonly number[];
  onBot: (() => void) | undefined;
}) {
  const t = useTheme();
  const figures = figuresOf(glance);
  return (
    <View style={styles.hero}>
      <View style={styles.top}>
        <View style={styles.grow}>
          <Text style={[styles.name, { color: t.label }]} numberOfLines={2} maxFontSizeMultiplier={1.6} selectable>
            {p.title}
          </Text>
          <LiveLine state={state} working={glance.working} stopped={stopped} />
        </View>
        <Tap onPress={onBot} label={p.title}>
          <Avatar name={p.title} size={84} picture={p} />
        </Tap>
      </View>
      {figures.length === 0 ? null : (
        <View style={styles.figures}>
          {figures.map((f) => (
            <Figure key={f.key} value={f.value} label={f.label} />
          ))}
        </View>
      )}
      {days.some((n) => n > 0) ? (
        <>
          <Bars days={days} color={paintOf(p.avatarColor, t.dark).body} empty={t.fill} />
          <View style={styles.barsFoot}>
            <Text style={[type.caption, { color: t.quiet }]}>2 weeks ago</Text>
            <Text style={[type.caption, { color: t.quiet }]}>Today</Text>
          </View>
        </>
      ) : null}
    </View>
  );
});

/** A number over its words, in a column of its own: a number that gains a digit moves nothing beside or under it. */
function Figure({ value, label }: { value: number; label: string }) {
  const t = useTheme();
  return (
    <View style={styles.figure}>
      <Count value={value} style={[styles.figureValue, ROUNDED, { color: t.label }]} />
      <Text style={[type.footnote, { color: t.quiet }]}>
        {label}
      </Text>
    </View>
  );
}

const BARS_HEIGHT = 56;

/** One bar a day, its height its merges against the busiest day; a day with none a short stub, so the days still read. */
const Bars = memo(function Bars({ days, color, empty }: { days: readonly number[]; color: string; empty: string }) {
  const most = Math.max(1, ...days);
  return (
    <View style={styles.bars} accessible accessibilityLabel={`${String(days.reduce((a, b) => a + b, 0))} merged in two weeks`}>
      {days.map((n, i) => (
        <Bar key={i} share={n / most} color={n === 0 ? empty : color} />
      ))}
    </View>
  );
});

/** A bar grows or shrinks to its new height on the page's curve; it never jumps. */
const Bar = memo(function Bar({ share, color }: { share: number; color: string }) {
  const reduce = useReduceMotion();
  const h = Math.max(3, Math.round(share * BARS_HEIGHT));
  const height = useSharedValue(h);
  useEffect(() => {
    height.value = reduce ? h : withTiming(h, { duration: dur.base, easing: ease.snap });
  }, [h, reduce, height]);
  const grown = useAnimatedStyle(() => ({ height: height.value }));
  return <Animated.View style={[styles.bar, { backgroundColor: color }, grown]} />;
});

/** A live agent's row: its state's glyph, its title, and how long it has run or its state's words. */
export const AgentLive = memo(function AgentLive({ agent, ran, onPress }: { agent: AgentLine; ran: string | undefined; onPress: () => void }) {
  const t = useTheme();
  const working = agent.state === "working" || agent.state === "starting";
  const value = working ? ran : agent.status;
  return (
    <Pressable accessibilityRole="button" onPress={onPress}>
      {({ pressed }) => (
        <View style={[styles.row, pressed && { backgroundColor: t.fillQuiet }]}>
          <View style={styles.lead}>
            <StateGlyph state={agentGlyph(agent.state)} />
          </View>
          <Text style={[type.body, styles.grow, { color: t.label }]} numberOfLines={1}>
            {agent.title}
          </Text>
          {value === undefined ? null : (
            <Text style={[type.callout, DIGITS, styles.value, { color: working ? t.quiet : t.secondary }]} numberOfLines={1}>
              {value}
            </Text>
          )}
          <Icon name="chevron" size={14} color={t.tertiary} weight="semibold" />
        </View>
      )}
    </Pressable>
  );
});

/** A merge: its title and when it landed. */
export const Landed = memo(function Landed({ pr, when, onPress }: { pr: PrRow; when: string; onPress: () => void }) {
  const t = useTheme();
  return (
    <Pressable accessibilityRole="button" onPress={onPress}>
      {({ pressed }) => (
        <View style={[styles.row, pressed && { backgroundColor: t.fillQuiet }]}>
          <View style={styles.lead}>
            <Icon name="check" size={15} color={t.quiet} weight="semibold" />
          </View>
          <Text style={[type.body, styles.grow, { color: t.label }]} numberOfLines={1}>
            {pr.title}
          </Text>
          <Text style={[type.callout, styles.value, { color: t.quiet }]}>{when}</Text>
          <Icon name="chevron" size={14} color={t.tertiary} weight="semibold" />
        </View>
      )}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  grow: { flex: 1 },
  count: { overflow: "visible" },
  liveWords: { flexShrink: 1 },
  live: { flexDirection: "row", alignItems: "center", gap: 7, minHeight: 20 },

  hero: { paddingTop: space.xl, paddingHorizontal: space.lg },
  top: { flexDirection: "row", alignItems: "center", gap: space.lg },
  name: { fontSize: 34, lineHeight: 40, fontWeight: "700", marginBottom: 4 },
  figures: { flexDirection: "row", gap: space.lg, marginTop: space.xl, marginBottom: space.md },
  figure: { minWidth: 128, flexShrink: 1, gap: 1 },
  figureValue: { fontSize: 28, lineHeight: 34, fontWeight: "600" },
  bars: { flexDirection: "row", alignItems: "flex-end", height: BARS_HEIGHT, gap: 4 },
  bar: { flex: 1, borderRadius: shape.bar },
  barsFoot: { flexDirection: "row", justifyContent: "space-between", marginTop: 6 },

  row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 48, paddingVertical: 10 },
  lead: { width: 16, alignItems: "center" },
  value: { flexShrink: 0, maxWidth: "45%", textAlign: "right" },
});
