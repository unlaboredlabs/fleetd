// A question as its card: outlined, on the thread's own ground, its words a step heavier than the talk around it, the
// bot's answers as pills and a quiet Dismiss. Answered, the answer stands where the pills were, with Undo while the hub
// still holds it. The same card in the chat and, on its own page, over the field.
import { useRef, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import Animated from "react-native-reanimated";
import { shape, type, useTheme } from "../../theme";
import { haptics } from "../../ui/haptics";
import { Markdown } from "../../ui/Markdown";
import { PRESSED_OPACITY, swapIn, useReduceMotion } from "../../ui/motion";
import type { AskAnswer } from "./chat";

/** `closed`: nobody answered it here, and it waits no more (taken back, or answered on another device). */
export type AskState = "waiting" | "held" | "answered" | "dismissed" | "closed";

export interface AskLook {
  readonly question: string;
  readonly options: readonly string[];
  readonly state: AskState;
  /** What was answered; none while it waits, or once dismissed. */
  readonly answer?: AskAnswer | undefined;
  readonly dismissed?: boolean | undefined;
  readonly failed?: boolean | undefined;
}

export function AskCard({
  look,
  page = false,
  bare = false,
  onAnswer,
  act,
  onDismiss,
  onUndo,
  words = (node) => node,
  style,
}: {
  look: AskLook;
  /** On its own page: the answer keeps the pills' height, so nothing moves as it takes their place. */
  page?: boolean;
  /** Under a card of the chat's own, which says what is asked: only Dismiss, and what came of it. */
  bare?: boolean;
  onAnswer?: ((option: string) => void) | undefined;
  /** What else opens from it: Take over. */
  act?: { readonly label: string; readonly run: () => void } | undefined;
  onDismiss?: (() => void) | undefined;
  onUndo?: (() => void) | undefined;
  /** What holds the question's words: the chat's menu over them. */
  words?: (node: ReactNode) => ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const waiting = look.state === "waiting";
  // The answer rises in where the pills were; one already there as the card is drawn stands still.
  const waited = useRef(waiting);
  if (waiting) waited.current = true;
  const options = onAnswer === undefined ? [] : look.options;
  const acts = options.length > 0 || act !== undefined;
  const question = <Markdown text={look.question} ink={t.label} weight="500" />;
  return (
    <View style={[bare ? undefined : [styles.card, { backgroundColor: t.bg, borderColor: t.separator }], style]}>
      {bare ? null : look.failed === true ? (
        <View style={styles.failed}>
          <View accessible accessibilityLabel="Failed" style={[styles.dot, { backgroundColor: t.danger }]} />
          <View style={styles.shrink}>{words(question)}</View>
        </View>
      ) : (
        words(question)
      )}
      {waiting ? (
        !acts && onDismiss === undefined ? null : (
          <View style={styles.pills}>
            {options.map((o) => (
              <Pill key={o} label={o} onPress={() => onAnswer?.(o)} />
            ))}
            {act === undefined ? null : <Pill label={act.label} onPress={act.run} />}
            {onDismiss === undefined ? null : <Pill label="Dismiss" quiet alone={!acts} onPress={onDismiss} />}
          </View>
        )
      ) : (
        <Animated.View {...(waited.current ? { entering: swapIn(reduce) } : {})} style={[styles.said, page && styles.saidPage]}>
          <Said look={look} />
          {look.state === "held" && onUndo !== undefined ? (
            <Pressable accessibilityRole="button" accessibilityLabel="Undo" hitSlop={12} onPress={onUndo} style={({ pressed }) => pressed && styles.pressed}>
              <Text style={[type.subhead, { color: t.label }]}>Undo</Text>
            </Pressable>
          ) : null}
        </Animated.View>
      )}
    </View>
  );
}

/** What came of it, on the card and in the list: the answer, or a quiet word. */
export const saidOf = (look: Pick<AskLook, "answer" | "dismissed" | "state">): { readonly text: string; readonly quiet: boolean } => {
  if (look.dismissed === true || look.state === "dismissed") return { text: "Dismissed", quiet: true };
  if (look.answer === undefined) return { text: look.state === "held" ? "Answered" : "Closed", quiet: true };
  return look.answer.text === "" ? { text: filesWord(look.answer.files), quiet: true } : { text: look.answer.text, quiet: false };
};

const filesWord = (n: number): string => (n === 1 ? "1 file" : `${String(n)} files`);

function Said({ look }: { look: AskLook }) {
  const t = useTheme();
  const { text, quiet } = saidOf(look);
  const who = look.answer?.who;
  const files = look.answer?.files ?? 0;
  return (
    <Text style={[type.subhead, styles.answer, { color: quiet ? t.secondary : t.label }]}>
      {who === undefined ? null : <Text style={styles.who}>{`${who}: `}</Text>}
      {text}
      {quiet || files === 0 ? null : <Text style={{ color: t.secondary }}>{`  ${filesWord(files)}`}</Text>}
    </Text>
  );
}

function Pill({ label, quiet = false, alone = false, onPress }: { label: string; quiet?: boolean; alone?: boolean; onPress: () => void }) {
  const t = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => {
        haptics.tap();
        onPress();
      }}
      style={({ pressed }) => [styles.pill, quiet ? (alone ? styles.pillAlone : null) : { backgroundColor: t.accentSoft }, pressed && styles.pressed]}
    >
      <Text style={[type.subhead, styles.pillText, { color: quiet ? t.secondary : t.label }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: shape.card, borderCurve: "continuous", paddingTop: 13, paddingRight: 14, paddingBottom: 14, paddingLeft: 16, gap: 11 },
  failed: { flexDirection: "row", gap: 8 },
  shrink: { flexShrink: 1 },
  dot: { width: 9, height: 9, borderRadius: 9 / 2, marginTop: 7 },
  // To the card's own edge on the left, 2 pt out of the words, as the design's.
  pills: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginLeft: -2 },
  pill: { minHeight: 40, borderRadius: 40 / 2, borderCurve: "continuous", paddingHorizontal: 9, paddingVertical: 10, flexGrow: 1, flexShrink: 1, alignItems: "center", justifyContent: "center" },
  // With nothing beside it, its word starts under the question's.
  pillAlone: { flexGrow: 0, marginLeft: -7 },
  pillText: { fontWeight: "600", textAlign: "center" },
  said: { flexDirection: "row", alignItems: "center", gap: 12, marginTop: -4 },
  saidPage: { minHeight: 40, marginTop: 0 },
  answer: { flex: 1, fontWeight: "600" },
  who: { fontWeight: "400" },
  pressed: { opacity: PRESSED_OPACITY },
});
