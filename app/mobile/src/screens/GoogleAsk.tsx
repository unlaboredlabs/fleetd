// A call through Google as the thing it sends, the desktop's card laid out for the phone (shared/googleAsk.ts gives both
// their words): the mail, the invitation, the changed event or the shared file as a card of its own, with who asks on a
// quiet line over it. At the larger text sizes the day or the file's mark goes from its left edge to its top.
import { useState } from "react";
import { Image, Pressable, StyleSheet, Text, useWindowDimensions, View, type ImageSourcePropType } from "react-native";
import { askSheet, firstOf, person, textStart, type AskLine, type AskPiece, type AskSheet, type GoogleAsk } from "../desktop";
import { exactRuns } from "../exact";
import { mono, shape, space, type, useTheme } from "../theme";
import { Avatar, type Pictured } from "../ui/Avatar";
import { Exact, Runs, useCopy } from "../ui/Exact";
import { haptics } from "../ui/haptics";

// Google's own marks as pictures of shared/googleMarks.ts: Calendar's has masks and a blur react-native-svg draws
// differently.
const MARKS: Readonly<Record<GoogleAsk["app"], ImageSourcePropType>> = {
  Gmail: require("../../assets/google/gmail.png") as ImageSourcePropType,
  Calendar: require("../../assets/google/calendar.png") as ImageSourcePropType,
  Drive: require("../../assets/google/drive.png") as ImageSourcePropType,
};

function Mark({ app, size }: { app: GoogleAsk["app"]; size: number }) {
  return <Image source={MARKS[app]} style={{ width: size, height: size }} accessible accessibilityRole="image" accessibilityLabel={app === "Gmail" ? app : `Google ${app}`} accessibilityIgnoresInvertColors />;
}

/** Who asks, for what, and the Google account it goes out from. */
export function GoogleAskHead({ ask, who, picture, at }: { ask: GoogleAsk; who: string; picture?: Pictured | undefined; at: string }) {
  const t = useTheme();
  return (
    <View style={styles.head} accessible>
      <Avatar name={who} size={20} picture={picture} />
      <Text style={[type.subhead, styles.fill, { color: t.secondary }]}>
        <Text style={[styles.bold, { color: t.label }]}>
          <Exact text={who} />
        </Text>
        {` wants to ${ask.wants}`}
        {ask.account === undefined ? null : (
          <>
            {` ${ask.account.how} `}
            <Text style={[styles.medium, { color: t.label }]}>
              <Exact text={ask.account.address} ltr />
            </Text>
          </>
        )}
      </Text>
      <Text style={[type.footnote, styles.at, { color: t.secondary }]}>{at}</Text>
    </View>
  );
}

export function GoogleAskSheet({ ask }: { ask: GoogleAsk }) {
  const t = useTheme();
  const wide = useWindowDimensions().fontScale > 1.4;
  const mail = ask.kind === "mail" || ask.kind === "reply";
  const sheet = askSheet(ask);
  const title = sheet.title === undefined ? null : <Title title={sheet.title} />;
  // Only what is beside the mark is narrower for it.
  const first = mail ? sheet.above.slice(0, 1) : sheet.above;
  const rest = mail ? sheet.above.slice(1) : sheet.lines;
  return (
    <View style={[styles.sheet, !wide && styles.row, { backgroundColor: t.surface }]}>
      {mail ? null : (
        <View style={[styles.leaf, wide ? styles.leafWide : styles.leafTall, { backgroundColor: t.fillQuiet }]}>
          {sheet.day === undefined ? <Mark app={ask.app} size={36} /> : <Day sheet={sheet} day={sheet.day} wide={wide} />}
        </View>
      )}
      <View style={[styles.content, !wide && styles.fill]}>
        <View style={styles.lines}>
          <View style={styles.top}>
            <View style={[styles.lines, styles.fill]}>
              <Lines lines={first} />
              {mail ? null : title}
            </View>
            {mail || sheet.day !== undefined ? <Mark app={ask.app} size={22} /> : null}
          </View>
          <Lines lines={rest} />
        </View>
        {mail ? title : null}
        {ask.text === undefined ? null : <Words label={ask.text.label} text={ask.text.value} />}
      </View>
    </View>
  );
}

/** The day an event is on, as a calendar's leaf; struck above it, the day it was on. */
function Day({ sheet, day, wide }: { sheet: AskSheet; day: NonNullable<AskSheet["day"]>; wide: boolean }) {
  const t = useTheme();
  const old = sheet.oldDay === undefined ? null : <Text style={[type.footnote, styles.old, !wide && styles.oldDay, { color: t.secondary }]}>{sheet.oldDay}</Text>;
  if (wide)
    return (
      <View>
        {old}
        <Text style={[type.headline, { color: t.label }]}>{`${day.weekday} ${day.day} ${day.month}`}</Text>
      </View>
    );
  return (
    <View style={styles.day} accessible>
      {old}
      <Text style={[type.footnote, { color: t.secondary }]}>{day.month}</Text>
      <Text style={[styles.number, { color: t.label }]}>{day.day}</Text>
      <Text style={[type.footnote, { color: t.secondary }]}>{day.weekday}</Text>
    </View>
  );
}

function Title({ title }: { title: NonNullable<AskSheet["title"]> }) {
  const t = useTheme();
  const [all, setAll] = useState(false);
  const start = textStart(title.text);
  const { copied, copy } = useCopy(title.text);
  return (
    <>
      <Pressable onLongPress={copy} delayLongPress={300} accessibilityRole="header" accessibilityHint={HOLD}>
        <Text style={[title.as === "id" ? styles.id : styles.title, { color: title.as === "quiet" ? t.secondary : t.label }]}>
          <Exact text={all ? title.text : (start ?? title.text)} />
          {start === undefined || all ? null : ELLIPSIS}
        </Text>
      </Pressable>
      {copied ? <Copied /> : null}
      {start === undefined ? null : <More all={all} more="Show all" onPress={() => setAll(!all)} />}
    </>
  );
}

function Lines({ lines }: { lines: readonly AskLine[] }) {
  return lines.map((l, i) => <Line key={i} line={l} />);
}

const HOLD = "Touch and hold to copy it exactly";
const ELLIPSIS = " …";

/** One line, the start of its people or of a long text alone until it is opened. A long press copies what it names. */
function Line({ line: l }: { line: AskLine }) {
  const t = useTheme();
  const [all, setAll] = useState(false);
  const people = l.people ?? [];
  const first = firstOf(people);
  const left = people.length - first.length;
  const texts = l.pieces?.flatMap((p) => (p.text === undefined || p.as === "old" ? [] : [p.text])) ?? [];
  const { copied, copy } = useCopy([...(people.length === 0 ? [] : [people.join(", ")]), ...texts].join(" "));
  const long = [...people, ...(l.pieces ?? []).flatMap((p) => p.text ?? [])].some((x) => textStart(x) !== undefined);
  const strong = l.old === true ? [] : (l.strong ?? people);
  const said = (
    <Text style={[l.large === true ? type.callout : type.subhead, { color: t.label }]}>
      {l.word === undefined ? null : <Text style={{ color: t.secondary }}>{l.word} </Text>}
      <Text style={l.old === true ? [styles.old, { color: t.secondary }] : undefined}>
        {(all ? people : first).map((who, i) => (
          <Text key={i} style={strong.includes(who) ? styles.medium : undefined}>
            {i === 0 ? null : ", "}
            <Person text={who} all={all} />
          </Text>
        ))}
      </Text>
      {l.pieces?.map((p, i) => <Piece key={i} piece={p} all={all} />)}
    </Text>
  );
  return (
    <>
      {people.length === 0 && texts.length === 0 ? (
        said
      ) : (
        <Pressable onLongPress={copy} delayLongPress={300} accessibilityHint={HOLD}>
          {said}
        </Pressable>
      )}
      {copied ? <Copied /> : null}
      {left > 0 || long ? <More all={all} more={left > 0 ? `and ${String(left)} more` : "Show all"} onPress={() => setAll(!all)} /> : null}
    </>
  );
}

const ZONE = /([A-Za-z])\/([A-Za-z])/gu; // iOS breaks a line after a slash: "Europe/London" goes to the next line whole.
function Start({ text, all }: { text: string; all: boolean }) {
  const start = all ? undefined : textStart(text);
  return (
    <>
      <Runs runs={exactRuns(start ?? text).map((r) => (r.mark ? r : { ...r, text: r.text.replace(ZONE, "$1/\u2060$2") }))} />
      {start === undefined ? null : ELLIPSIS}
    </>
  );
}

/** Someone, by name with the address beside it, or by the address alone. */
function Person({ text, all }: { text: string; all: boolean }) {
  const t = useTheme();
  const { name, address } = person(text);
  if (name === undefined) return <Start text={address} all={all} />;
  return (
    <>
      <Start text={name} all={all} />{" "}
      <Text style={[styles.regular, { color: t.secondary }]}>
        <Start text={address} all={all} />
      </Text>
    </>
  );
}

function Piece({ piece: p, all }: { piece: AskPiece; all: boolean }) {
  const t = useTheme();
  const style = p.as === undefined ? undefined : p.as === "new" || p.as === "strong" ? styles.medium : [{ color: t.secondary }, p.as === "old" && styles.old];
  return <Text style={style}>{p.own ?? (p.who === true ? <Person text={p.text} all={all} /> : <Start text={p.text} all={all} />)}</Text>;
}

/** The text that goes out, its start alone while it is long. */
function Words({ label, text }: { label: string; text: string }) {
  const t = useTheme();
  const [all, setAll] = useState(false);
  const start = textStart(text);
  const { copied, copy } = useCopy(text);
  return (
    <View style={styles.lines}>
      <Pressable onLongPress={copy} delayLongPress={300} accessibilityHint={`${label}. ${HOLD}`}>
        <Text style={[type.callout, { color: t.label }]}>
          <Exact text={all ? text : (start ?? text)} lines />
          {start === undefined || all ? null : ELLIPSIS}
        </Text>
      </Pressable>
      {copied ? <Copied /> : null}
      {start === undefined ? null : <More all={all} more="Show all" onPress={() => setAll(!all)} />}
    </View>
  );
}

function Copied() {
  const t = useTheme();
  return <Text style={[type.footnote, { color: t.secondary }]}>Copied</Text>;
}

function More({ all, more, onPress }: { all: boolean; more: string; onPress: () => void }) {
  const t = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: all }}
      hitSlop={10}
      style={styles.more}
      onPress={() => {
        haptics.select();
        onPress();
      }}
    >
      <Text style={[type.subhead, styles.moreWords, { color: t.secondary }]}>{all ? "Show less" : more}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  head: { flexDirection: "row", alignItems: "flex-start", gap: space.sm },
  // On the first line's middle.
  at: { lineHeight: 20 },
  fill: { flex: 1 },
  bold: { fontWeight: "600" },
  medium: { fontWeight: "500" },
  regular: { fontWeight: "400" },
  old: { textDecorationLine: "line-through" },
  sheet: { borderRadius: shape.card, borderCurve: "continuous", overflow: "hidden" },
  row: { flexDirection: "row" },
  leaf: { paddingVertical: 14 },
  leafTall: { width: 80, alignItems: "center" },
  leafWide: { paddingHorizontal: space.lg },
  day: { alignItems: "center" },
  oldDay: { marginBottom: space.sm },
  number: { fontSize: 34, lineHeight: 40, fontWeight: "600", letterSpacing: -0.5, fontVariant: ["tabular-nums"] },
  content: { gap: space.md, paddingHorizontal: space.lg, paddingTop: 14, paddingBottom: space.lg },
  top: { flexDirection: "row", gap: space.md },
  lines: { gap: 3 },
  title: { fontSize: 18, lineHeight: 23, fontWeight: "600" },
  id: { fontFamily: mono, fontSize: 14, lineHeight: 19 },
  more: { alignSelf: "flex-start" },
  moreWords: { textDecorationLine: "underline" },
});
