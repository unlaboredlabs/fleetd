// The lead's turn as one line over the composer, the desktop's own (screens/chat/TurnLine.tsx): never a row of the
// thread, so nothing in it moves as the line comes, changes or goes (D392). While the turn runs: a live glyph (thinking
// walks its ring, anything else is grain), what the lead does now in the desktop's words under its dither scan, and how
// long the turn has run, faint, counting. Writing the reply is a step like any other, so the line holds through it. A
// new wording crossfades in place, rising a few points, held steady as the desktop's are (shared/steady.ts useSteady:
// it stays a second at least, and the short gap between two tool calls never shows), so a passing step doesn't
// flicker; the count ticks without fading. Once a turn of yours ends the line says "Worked for 4s" a moment (the reply keeps the time
// it took with its own, a drag left away: ui/Reveal.tsx), then fades. VoiceOver hears it turn from thinking to working
// and back, never each tick. Off screen (`still`) the glyph holds still, and the scan and the count stop.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Image, StyleSheet, Text, View } from "react-native";
import Animated, { useAnimatedStyle, useDerivedValue, useSharedValue } from "react-native-reanimated";
import { sentenceCase, useSteady, wakeShown, workedFor } from "../desktop";
import { LOOP_BEATS } from "../glyph";
import { shallowEqual, useHubSelect } from "../hubContext";
import type { Key } from "../store";
import { mono, shape, space, type, useTheme } from "../theme";
import { codeRuns, leadActivityOf, SWEEP, SWEEP_WIDTH, turnView } from "../turn";
import { useAnnounceChange } from "../ui/announce";
import { chatWakeIn, wakeIn } from "../wake";
import { swapIn, swapOut, useBeat, useReduceMotion } from "../ui/motion";
import { GLYPH_SIZE, StateGlyph } from "../ui/StateGlyph";

/** The line's height; the thread keeps this much room over the composer for it, always, so it never moves for it. */
export const TURN_LINE_HEIGHT = 20;
/** How long "Worked for" stays over the composer once the turn is over; the reply's time column keeps it after. */
const HOLD_MS = 3_000;

interface Words {
  readonly key: string;
  readonly glyph: "thinking" | "working" | "done";
  /** What it does now, or how long it worked. */
  readonly now: string;
}

export function TurnLine({ chatKey, writing, still }: { chatKey: Key; writing: boolean; still: boolean }) {
  // Scoped subscription: only redraws when this chat's turn/activity/wake state actually changes.
  const slice = useHubSelect(
    (state) => ({
      running: state.chatStates[chatKey]?.leadWorking === true,
      activity: leadActivityOf(state, chatKey),
      since: state.turnSince[chatKey],
      ended: state.turnWorked[chatKey],
      asked: chatWakeIn(state, chatKey, writing) !== undefined,
      waking: wakeShown(wakeIn(state, chatKey, writing)),
    }),
    shallowEqual,
  );
  const running = slice?.running === true;
  const activity = slice?.activity;
  const since = slice?.since;
  const ended = slice?.ended;
  const theme = useTheme();
  const reduce = useReduceMotion();
  // A turn of yours (one your message waited on) seen running here, by its start: only its end says "Worked for" here,
  // not one long over as the chat opens, nor the lead's own turns (an agent's news, an automation), which change
  // nothing over the composer (D855).
  const asked = slice?.asked === true;
  const [seen, setSeen] = useState<number>();
  if (running && asked && since !== undefined && seen !== since) setSeen(since);
  const over = !running && ended !== undefined && ended.since === seen;
  const [held, setHeld] = useState<number>();
  useEffect(() => {
    if (!over) return;
    const timer = setTimeout(() => setHeld(seen), HOLD_MS);
    return () => clearTimeout(timer);
  }, [over, seen]);
  // The lead at its turn: while your message waits the bot in the reply's place says it (WakeRow.tsx), and on its own
  // turns (an agent's news, an automation) only the header's "Working…" does. So the line says nothing then.
  const waking = slice?.waking === true;
  const view = running && !waking ? turnView(writing ? { kind: "writing" } : activity, since, 0) : undefined;
  // A turn under a second says nothing: "Worked for 0s" reads as nothing having happened.
  const worked = over && held !== seen && ended.until - ended.since >= 1000 ? workedFor(ended.until - ended.since) : undefined;
  const glyph = view?.glyph;
  const now = view?.now;
  const want = useMemo((): Words | undefined => {
    if (glyph !== undefined && now !== undefined) return { key: `${glyph}|${now}`, glyph, now };
    return worked === undefined ? undefined : { key: `done|${worked}`, glyph: "done", now: `Worked for ${worked}` };
  }, [glyph, now, worked]);
  // Thinking, working with nothing more known, and no line at all are the quiet states between steps.
  const cur = useSteady(want, want?.key ?? "", want === undefined || want.now === "Thinking" || want.now === "Working");
  const [nowMs, setNow] = useState(() => Date.now());
  const counting = cur !== undefined && cur.glyph !== "done" && running && since !== undefined && !still;
  useEffect(() => {
    if (!counting) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [counting]);
  const count = cur !== undefined && cur.glyph !== "done" && running && since !== undefined ? workedFor(nowMs - since) : undefined;
  // Said as it turns from thinking to working and back, and as it ends, not at each step or second, nor as the chat opens.
  useAnnounceChange(cur === undefined ? undefined : cur.glyph === "thinking" ? "Thinking" : cur.glyph === "done" ? cur.now : "Working");
  return (
    <View style={styles.line} pointerEvents="none">
      {cur === undefined ? null : (
        <Animated.View
          key={cur.key}
          entering={swapIn(reduce)}
          exiting={swapOut(reduce)}
          // A soft patch of the thread's ground behind it keeps it legible over the thread scrolled up.
          style={[styles.layer, { backgroundColor: theme.thread, shadowColor: theme.thread }]}
          accessible
          accessibilityRole="text"
          accessibilityLabel={cur.now}
        >
          <Layer words={cur} count={count} still={still} />
        </Animated.View>
      )}
    </View>
  );
}

function Layer({ words, count, still }: { words: Words; count: string | undefined; still: boolean }) {
  const theme = useTheme();
  const done = words.glyph === "done";
  return (
    <>
      <View style={styles.glyph}>
        <StateGlyph state={words.glyph} still={still} />
      </View>
      <Swept still={still || done}>
        <Text style={[type.footnote, styles.now, done ? { color: theme.secondary, fontWeight: "400" } : { color: theme.label }]} numberOfLines={1}>
          {codeRuns(words.now).map((r, i) =>
            r.code ? (
              <Text key={i} style={styles.code}>
                {r.text}
              </Text>
            ) : (
              r.text
            ),
          )}
        </Text>
      </Swept>
      {count === undefined ? null : <Text style={[type.footnote, styles.text, styles.count, { color: theme.tertiary }]}>{count}</Text>}
    </>
  );
}

/** Words under the desktop's dither scan: a checkered band of the thread's ground that steps across them on the beat. */
function Swept({ still, children }: { still: boolean; children: ReactNode }) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const moving = !still && !reduce;
  const beat = useBeat(moving);
  const width = useSharedValue(0);
  const step = useDerivedValue(() => Math.floor(beat.value) % LOOP_BEATS);
  const band = useAnimatedStyle(() => {
    const w = width.value * SWEEP_WIDTH;
    return { width: w, transform: [{ translateX: (SWEEP[step.value] ?? SWEEP[0]) * w }] };
  });
  return (
    <View style={styles.swept} onLayout={(e) => (width.value = e.nativeEvent.layout.width)}>
      {children}
      {moving ? (
        <Animated.View pointerEvents="none" style={[styles.band, band]}>
          <Image source={require("../../assets/dither.png")} resizeMode="repeat" tintColor={t.thread} style={StyleSheet.absoluteFill} />
        </Animated.View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  line: { height: TURN_LINE_HEIGHT },
  layer: {
    position: "absolute",
    top: 0,
    left: 0,
    maxWidth: "100%",
    height: TURN_LINE_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    borderRadius: shape.tag,
    shadowOpacity: 1,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 0 },
  },
  glyph: { width: GLYPH_SIZE, alignItems: "center" },
  swept: { flexShrink: 1, overflow: "hidden" },
  text: { lineHeight: TURN_LINE_HEIGHT },
  now: { fontWeight: "500", lineHeight: TURN_LINE_HEIGHT },
  code: { fontFamily: mono, fontSize: 12 },
  count: { fontVariant: ["tabular-nums"] },
  band: { position: "absolute", top: 0, bottom: 0, left: 0 },
});
