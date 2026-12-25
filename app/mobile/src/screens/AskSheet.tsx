// A card that asks for something, the desktop's (Ask.tsx) laid out for the phone as the Google cards are: who asks and
// for what on a quiet line, what it is about on a sheet, what a yes leads to on the sheet's left edge in fleetd's words,
// and the answers under it. What the bot wrote stands in quotation marks; nothing fleetd says does. Answered, it keeps
// its size: how it went stands where the answers were. At the larger text sizes the left edge goes to the top.
import { createContext, useContext, useState, type ReactNode } from "react";
import { Alert, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { Path, Svg } from "react-native-svg";
import { readCall, textStart, unquoted } from "../desktop";
import { FSI, markRuns, PDI } from "../exact";
import { useHubSelect } from "../hubContext";
import { waitsOnOther } from "../lists";
import { mono, shape, space, type, useTheme } from "../theme";
import { Avatar, type Pictured } from "../ui/Avatar";
import { Exact, Runs } from "../ui/Exact";
import { haptics } from "../ui/haptics";
import { Icon, type IconName } from "../ui/Icon";

export type Sign = "undo" | "money" | "secret" | "access" | "send" | "write" | "site" | "click" | "once" | "blocked" | "vault" | "variables" | "turn" | "ended";

const SIGNS: Readonly<Record<Sign, { readonly icon: IconName | undefined; readonly words: string }>> = {
  undo: { icon: undefined, words: "Can't be undone" },
  money: { icon: "money", words: "Costs money" },
  secret: { icon: "credential", words: "Uses a secret" },
  access: { icon: "addPerson", words: "Gives access" },
  send: { icon: "sendOut", words: "Sends" },
  write: { icon: "edit", words: "Makes a change" },
  site: { icon: "browser", words: "First visit" },
  click: { icon: "tap", words: "Last step" },
  once: { icon: "prompt", words: "Runs once" },
  blocked: { icon: "refused", words: "Blocked" },
  vault: { icon: "lock", words: "Into the workspace vault" },
  variables: { icon: "credential", words: "Into the bot's variables" },
  turn: { icon: "browser", words: "Your turn" },
  ended: { icon: "browser", words: "Ended" },
};

/** Answered: what the sheet says stays to read, all of it grey. */
const Quiet = createContext(false);
const useInk = () => {
  const t = useTheme();
  return useContext(Quiet) ? t.secondary : t.label;
};

/** The arrow that takes a thing back, crossed out: there is no way back. */
function NoWayBack({ color }: { color: string }) {
  return (
    <Svg width={28} height={28} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M3.5 4.5v4.75h4.75" />
      <Path d="M3.9 9.2a8.6 8.6 0 1 1-.4 4.3" />
      <Path d="m9.75 9.75 4.75 4.75m0-4.75-4.75 4.75" />
    </Svg>
  );
}

/** Who asks; `children`: for what, after its name. */
export function AskHead({ who, picture, at, children }: { who: string; picture?: Pictured | undefined; at?: string | undefined; children: ReactNode }) {
  const t = useTheme();
  return (
    <View style={styles.head} accessible accessibilityRole="header">
      <Avatar name={who} size={20} picture={picture} />
      <Text style={[type.subhead, styles.fill, { color: t.secondary }]}>
        <Text style={[styles.bold, { color: t.label }]}>
          <Exact text={who} />
        </Text>{" "}
        {children}
      </Text>
      {at === undefined ? null : <Text style={[type.footnote, styles.at, { color: t.secondary }]}>{at}</Text>}
    </View>
  );
}

/** A name fleetd knows, in its own sentence. */
export function Name({ text }: { text: string }) {
  const t = useTheme();
  return (
    <Text style={[styles.medium, { color: t.label }]}>
      <Exact text={text} ltr />
    </Text>
  );
}

/** A name the bot gave a thing, inside fleetd's own sentence: in quotation marks, as all it wrote. */
export function Quote({ text }: { text: string }) {
  const t = useTheme();
  return (
    <Text style={[styles.medium, { color: t.label }]}>
      “<Exact text={unquoted(text)} />”
    </Text>
  );
}

export function Mono({ text }: { text: string }) {
  return (
    <Text style={styles.mono}>
      <Exact text={text} ltr />
    </Text>
  );
}

/** `icon`: the sign's, where what it is about has its own. `bar`: over the sheet's words, edge to edge. `foot`: what is typed, at its foot. `cell`: on a grouped page, as its other cards are. */
export function AskSheet({ sign, icon, bar, foot, quiet = false, cell = false, children }: { sign?: Sign | undefined; icon?: IconName; bar?: ReactNode; foot?: ReactNode; quiet?: boolean; cell?: boolean; children: ReactNode }) {
  const t = useTheme();
  const wide = useWindowDimensions().fontScale > 1.4;
  const known = sign === undefined ? undefined : SIGNS[sign];
  const grave = !quiet && (sign === "undo" || sign === "blocked");
  const ink = quiet ? t.secondary : grave ? t.danger : t.label;
  return (
    <View style={[styles.sheet, !wide && styles.row, { backgroundColor: cell ? t.cell : t.surface }]}>
      {known === undefined ? null : (
        <View style={[styles.leaf, wide ? styles.leafWide : styles.leafTall, { backgroundColor: grave ? t.dangerSoft : t.fillQuiet }]} accessible accessibilityLabel={known.words}>
          {known.icon === undefined ? <NoWayBack color={ink} /> : <Icon name={icon ?? known.icon} size={26} color={ink} weight="regular" />}
          <Text style={[type.footnote, styles.sign, wide && styles.signWide, { color: grave ? t.label : t.secondary }]}>{known.words}</Text>
        </View>
      )}
      <View style={!wide && styles.fill}>
        {bar}
        <Quiet value={quiet}>
          <View style={styles.content}>{children}</View>
        </Quiet>
        {foot}
      </View>
    </View>
  );
}

/** The real address, as a browser shows it, never the name a site gives itself. */
export function Address({ domain }: { domain: string }) {
  const t = useTheme();
  return (
    <View style={[styles.bar, { backgroundColor: t.fillQuiet }]}>
      <Icon name="lock" size={12} color={t.secondary} />
      <Text style={[styles.mono, styles.fill, { color: t.label }]}>
        <Exact text={domain} ltr />
      </Text>
    </View>
  );
}

const TITLE_MAX = 150;

/** The bot's own words, in quotation marks; of a long one the first sentence is the title. `code` spans in monospace. */
export function Said({ text }: { text: string }) {
  const all = unquoted(text.trim());
  const end = all.length <= TITLE_MAX ? -1 : all.search(/[.!?]\s/u) + 1;
  const ink = { color: useInk() };
  return (
    <>
      <Text style={[styles.title, ink]}>
        “<WithCode text={end <= 0 ? all : all.slice(0, end)} />
        {end <= 0 ? "”" : null}
      </Text>
      {end <= 0 ? null : (
        <Text style={[type.callout, ink]}>
          <WithCode text={all.slice(end).trim()} />”
        </Text>
      )}
    </>
  );
}

/** The asker's own words (why) with their `code` spans drawn in monospace. Never for what goes out: that shows as is. */
export function WithCode({ text }: { text: string }) {
  // The whole in one isolate, as Exact's, with each part's marks inside it.
  const parts = text.split(/(`[^`\n]+`)/u);
  return (
    <>
      {FSI}
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <Text key={i} style={styles.code}>
            <Runs runs={markRuns(p.slice(1, -1))} />
          </Text>
        ) : (
          <Runs key={i} runs={markRuns(p, true)} />
        ),
      )}
      {PDI}
    </>
  );
}

/** What the card is about, by name. */
export function Title({ children, code = false, sum = false }: { children: ReactNode; code?: boolean; sum?: boolean }) {
  return <Text style={[styles.title, code && styles.titleCode, sum && styles.sum, { color: useInk() }]}>{children}</Text>;
}

/** What fleetd knows of it. */
export function Fact({ children, tone }: { children: ReactNode; tone?: "danger" | "warning" }) {
  const t = useTheme();
  return <Text style={[type.subhead, { color: tone !== undefined && !useContext(Quiet) ? t[tone] : t.secondary }]}>{children}</Text>;
}

function Long({ text, lines = false }: { text: string; lines?: boolean }) {
  const t = useTheme();
  const [all, setAll] = useState(false);
  const start = textStart(text);
  return (
    <>
      <Exact text={all ? text : (start ?? text)} lines={lines} />
      {start === undefined ? null : (
        <>
          {all ? " " : "… "}
          <Text accessibilityRole="button" suppressHighlighting style={[type.subhead, styles.regular, styles.underline, { color: t.secondary }]} onPress={() => { haptics.select(); setAll(!all); }}>
            {all ? "Show less" : "Show all"}
          </Text>
        </>
      )}
    </>
  );
}

/** What a call to another connection's tool sends: to whom, its title and text, and the rest by name. */
export function CallSheet({ input }: { input: string }) {
  const t = useTheme();
  const c = readCall(input);
  const quiet = { color: t.secondary };
  const ink = { color: useInk() };
  return (
    <>
      {c.to.map((one) => (
        <Text key={one.word} style={[type.subhead, ink]}>
          <Text style={quiet}>{one.word} </Text>
          <Long text={one.values.join(", ")} />
        </Text>
      ))}
      {c.title === undefined ? null : <Title><Long text={c.title} /></Title>}
      {c.text === undefined ? null : (
        <Text style={[type.callout, ink]}>
          <Long text={c.text} lines />
        </Text>
      )}
      {c.rest.map((r) => (
        <Text key={r.name} style={[type.subhead, ink]}>
          <Text style={quiet}><Exact text={`${r.name.charAt(0).toUpperCase()}${r.name.slice(1).replaceAll("_", " ")}`} /> </Text>
          <Exact text={r.value} />
        </Text>
      ))}
      {c.more === 0 ? null : <Fact>{c.rest.length === 0 && c.to.length === 0 && c.title === undefined ? "Too much to show here" : `and ${String(c.more)} more`}</Fact>}
    </>
  );
}

/**
 * The line that opens what is behind the card (opening it answers nothing), and beside it why an answer didn't go
 * through: two lines of that have their room before anything failed, so the card stays as high, and a press shows a
 * longer one whole.
 */
export function More({ words, failed, onPress }: { words: string; failed?: string | undefined; onPress: () => void }) {
  const t = useTheme();
  return (
    <View style={styles.under}>
      <Pressable
        accessibilityRole="button"
        hitSlop={10}
        style={styles.more}
        onPress={() => {
          haptics.select();
          onPress();
        }}
      >
        <Text style={[type.subhead, { color: t.secondary }]}>{words}</Text>
        <Icon name="chevron" size={11} color={t.tertiary} weight="semibold" />
      </Pressable>
      {failed === undefined ? null : (
        <Text style={[type.footnote, styles.fill, { color: t.danger }]} numberOfLines={2} accessibilityLiveRegion="polite" onPress={() => Alert.alert("Your answer", failed)}>
          {failed}
        </Text>
      )}
    </View>
  );
}

/** The answers side by side; how it went in their place, as tall as they were, once `said`. */
export function Answers({ said, requestId, children }: { said?: string | undefined; requestId?: string | undefined; children: ReactNode }) {
  const t = useTheme();
  const other = useHubSelect((s) => (requestId === undefined ? undefined : waitsOnOther(s, requestId)));
  // Two words don't fit half a row each at the larger text sizes: one under the other, the yes on top.
  const stacked = useWindowDimensions().fontScale > 1.4;
  return (
    <View>
      {other === undefined || said !== undefined ? null : <Text style={[type.subhead, styles.waits, { color: t.secondary }]}>{`Waiting on ${other}`}</Text>}
      <View
        style={[styles.answers, stacked && styles.stacked, said !== undefined && styles.gone]}
        pointerEvents={said === undefined ? "auto" : "none"}
        accessibilityElementsHidden={said !== undefined}
        importantForAccessibility={said === undefined ? "auto" : "no-hide-descendants"}
      >
        {children}
      </View>
      {said === undefined ? null : (
        <View style={styles.said}>
          <Text style={[type.subhead, { color: t.secondary }]} accessibilityLiveRegion="polite">
            {said}
          </Text>
        </View>
      )}
    </View>
  );
}

export const styles = StyleSheet.create({
  // No edge holds its answers to it, so space does: the next one's asker never reads as this one's.
  ask: { gap: space.sm, paddingVertical: space.md },
  head: { flexDirection: "row", alignItems: "flex-start", gap: space.sm },
  at: { lineHeight: 20 },
  fill: { flex: 1 },
  bold: { fontWeight: "600" },
  medium: { fontWeight: "500" },
  regular: { fontWeight: "400" },
  underline: { textDecorationLine: "underline" },
  sheet: { borderRadius: shape.card, borderCurve: "continuous", overflow: "hidden" },
  row: { flexDirection: "row" },
  leaf: { paddingVertical: 14, gap: 6 },
  leafTall: { width: 80, alignItems: "center", paddingHorizontal: 6 },
  leafWide: { flexDirection: "row", alignItems: "center", paddingHorizontal: space.lg },
  sign: { textAlign: "center" },
  signWide: { flexShrink: 1, textAlign: "left" },
  content: { gap: 6, paddingHorizontal: space.lg, paddingTop: 14, paddingBottom: space.lg },
  bar: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: space.lg, paddingVertical: 9 },
  title: { fontSize: 18, lineHeight: 23, fontWeight: "600" },
  titleCode: { fontFamily: mono, fontSize: 16 },
  sum: { fontSize: 30, lineHeight: 36, letterSpacing: -0.5, fontVariant: ["tabular-nums"] },
  mono: { fontFamily: mono, fontSize: 13, lineHeight: 20 },
  code: { fontFamily: mono },
  under: { flexDirection: "row", alignItems: "center", gap: space.lg, minHeight: 36 },
  more: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: 28 },
  waits: { paddingBottom: space.sm },
  answers: { flexDirection: "row", gap: space.md, marginTop: space.xs },
  stacked: { flexDirection: "column-reverse", gap: space.sm },
  gone: { opacity: 0 },
  said: { ...StyleSheet.absoluteFill, justifyContent: "center" },
});
