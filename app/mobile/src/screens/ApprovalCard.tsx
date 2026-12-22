// One open approval as one calm card: who asks and what, every field that decides it in full (who it reaches, as
// whom, what it says: the card is what the person approves), a raw input behind Details, a command itself behind Show
// command (closed on every card: its reason, risk and folder are what a person approves on), and Approve and Deny.
// Money, irreversible and secret-using asks say so in a quiet line, its words in the label's ink beside the orange
// symbol, as iOS draws a warning. A character that hides or reorders text shows as its mark (⟨U+202E⟩), each field
// isolated, under a line saying so, shown while the command is closed too. Shown inline in its chat, where it is
// answered; once answered, one line says how it went (ApprovalOutcomeLine). A press taps; the success buzz waits for
// the hub's yes.
import * as Clipboard from "expo-clipboard";
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { useHubSelect, type ChatInfoProps, type RootParams } from "../hubContext";
import { listTime } from "../chatView";
import { firstOf, HIDDEN_WARNING, marked, textStart, type AskField, type GoogleAsk, type HubError, type HumanRequest } from "../desktop";
import { exactRuns, FSI, markRuns, PDI, type Run } from "../exact";
import { approvalOutcome, approvalView, fieldCopy, moreWords, type ApprovalField, type ApprovalView } from "../lists";
import { mono, space, type, useTheme } from "../theme";
import { useAnnounce, useAnnounceChange } from "../ui/announce";
import { Avatar, type Pictured } from "../ui/Avatar";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { haptics } from "../ui/haptics";
import { Icon, type IconName } from "../ui/Icon";
import { useNow } from "./time";

const RISK: Record<NonNullable<ApprovalView["risk"]>, { icon: IconName; text: string }> = {
  money: { icon: "money", text: "Spends money" },
  irreversible: { icon: "irreversible", text: "Can't be undone" },
  credential: { icon: "credential", text: "Uses a secret" },
};

export function ApprovalCard({
  request,
  projectTitle,
  picture,
  answering,
  error,
  onAnswer,
}: {
  request: HumanRequest;
  projectTitle: string | undefined;
  picture?: Pictured | undefined;
  answering: boolean;
  error: HubError | undefined;
  /** Whether the hub took it. */
  onAnswer: (decision: "approve" | "deny") => Promise<boolean>;
}) {
  const t = useTheme();
  const now = useNow();
  const navigation = useNavigation<NavigationProp<RootParams>>();
  const view = approvalView(request, projectTitle);
  const risk = view.risk === undefined ? undefined : RISK[view.risk];
  const shown = view.fields.filter((f) => f.more !== true);
  const hidden = view.fields.some((f) => f.more === true);
  // What went wrong and what to do: "Not connected to the workspace. Wait for the connection to come back."
  const failed = error === undefined ? undefined : `${error.message} ${error.fix ?? ""}`.trim();
  useAnnounce(failed);
  const answer = (decision: "approve" | "deny") => {
    haptics.tap();
    void onAnswer(decision).then((ok) => {
      if (!ok) haptics.warning();
      else if (decision === "approve") haptics.success();
      else haptics.firm();
    });
  };
  return (
    <Card>
      <View style={styles.head} accessible accessibilityLabel={`${marked(view.title)}${risk === undefined ? "" : `. ${risk.text}`}`}>
        <Avatar name={view.who} size={40} picture={picture} />
        <View style={styles.who}>
          <View style={styles.whoTop}>
            <Text style={[type.headline, styles.grow, { color: t.label }]} numberOfLines={1}>
              <Exact text={view.who} />
            </Text>
            <Text style={[type.footnote, { color: t.secondary }]}>{listTime(request.createdAt, now)}</Text>
          </View>
          <Text style={[type.subhead, { color: t.secondary }]}>
            <Exact text={view.wants} />
          </Text>
        </View>
      </View>
      {risk === undefined ? null : (
        <View style={[styles.risk, { backgroundColor: t.warningSoft }]}>
          <Icon name={risk.icon} size={14} color={t.warning} weight="semibold" />
          <Text style={[type.footnote, styles.riskText, { color: t.label }]}>{risk.text}</Text>
        </View>
      )}
      {!view.hidden ? null : (
        <View style={[styles.risk, { backgroundColor: t.warningSoft }]}>
          <Icon name="hidden" size={14} color={t.warning} weight="semibold" />
          <Text style={[type.footnote, styles.riskText, { color: t.label }]}>{HIDDEN_WARNING}</Text>
        </View>
      )}
      {view.ask === undefined ? null : <GoogleAskView key={request.requestId} ask={view.ask} />}
      {shown.length === 0 ? null : (
        <View style={styles.fields}>
          {shown.map((f) => (
            <Field key={f.label} field={f} />
          ))}
        </View>
      )}
      {!hidden ? null : (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            haptics.select();
            navigation.navigate("ChatInfo", { screen: "ApprovalDetails", params: { requestId: request.requestId } });
          }}
          hitSlop={10}
          style={styles.details}
        >
          <Text style={[type.subhead, { color: t.accent }]}>{moreWords(request, false)}</Text>
          <Icon name="chevron" size={12} color={t.tertiary} weight="semibold" />
        </Pressable>
      )}
      {failed === undefined ? null : (
        <Text style={[type.footnote, { color: t.danger }]} accessibilityLiveRegion="polite">
          {failed}
        </Text>
      )}
      <View style={styles.actions}>
        <Button
          label="Deny"
          kind="tinted"
          destructive
          size="large"
          grow
          disabled={answering}
          onPress={() => answer("deny")}
        />
        <Button
          label="Approve"
          size="large"
          grow
          busy={answering}
          onPress={() => answer("approve")}
        />
      </View>
    </Card>
  );
}

export function ApprovalDetails({ route }: ChatInfoProps<"ApprovalDetails">) {
  const theme = useTheme();
  const request = useHubSelect((state) => state.requests?.find((item) => item.requestId === route.params.requestId));
  const view = request === undefined ? undefined : approvalView(request, undefined);
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={styles.page}>
      {view === undefined ? <Text style={[type.body, { color: theme.secondary }]}>No longer awaiting approval</Text> : (
        <>
          {view.hidden ? <Text style={[type.subhead, { color: theme.label }]}>{HIDDEN_WARNING}</Text> : null}
          {view.fields.map((field) => <Field key={field.label} field={field} />)}
        </>
      )}
    </ScrollView>
  );
}

/**
 * An approval in its chat once its card is gone: "Approved by ada · 9:41". VoiceOver hears it as it changes while
 * shown, and as it first shows when `justAnswered` (its card was on screen a moment ago), so the person who answered
 * hears that it went through; never for history as a chat opens or a row comes back into view.
 */
export function ApprovalOutcomeLine({
  item,
  decided,
  justAnswered = false,
}: {
  item: Parameters<typeof approvalOutcome>[0];
  decided: HumanRequest | undefined;
  justAnswered?: boolean;
}) {
  const t = useTheme();
  const now = useNow();
  const outcome = approvalOutcome(item, decided);
  const text = outcome.at === undefined ? outcome.text : `${outcome.text}, ${listTime(outcome.at, now)}`;
  useAnnounceChange(outcome.tone === "waiting" ? undefined : outcome.text, justAnswered);
  return (
    <View style={styles.outcome} accessible accessibilityLabel={text}>
      {outcome.tone === "failed" ? <Icon name="error" size={13} color={t.warning} /> : null}
      <Text style={[type.footnote, styles.outcomeText, { color: t.quiet }]} numberOfLines={1}>{text}</Text>
    </View>
  );
}

/**
 * One field: its label, then its value as drawn. The drawn text holds marks and isolates, so it isn't selectable; a
 * long press copies the exact text instead (fieldCopy), as the desktop's Copy does.
 */
export function Field({ field: f }: { field: ApprovalField }) {
  const t = useTheme();
  const { copied, copy } = useCopy(fieldCopy(f));
  return (
    <Pressable style={styles.field} onLongPress={copy} delayLongPress={300} accessibilityHint="Touch and hold to copy it exactly">
      <Text style={[type.footnote, { color: t.secondary }]}>{copied ? `${f.label}, Copied` : f.label}</Text>
      <Text style={[f.mono === true ? styles.mono : type.subhead, { color: t.label }]}>
        <Value field={f} />
      </Text>
    </Pressable>
  );
}

/** Copies `text` as it is, and for a moment says so. */
const useCopy = (text: string): { copied: boolean; copy: () => void } => {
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
  return { copied, copy };
};

/** What a call through Google sends (shared/googleAsk.ts, as on the desktop): who gets it, then the text as it will read. */
function GoogleAskView({ ask }: { ask: GoogleAsk }) {
  const t = useTheme();
  return (
    <View style={styles.ask}>
      {ask.fields.map((f) => (
        <AskRow key={f.label} field={f} />
      ))}
      {ask.text === undefined ? null : (
        <View style={[styles.askText, { borderTopColor: t.separator }]}>
          <AskValue label={ask.text.label} text={ask.text.value} lines />
        </View>
      )}
    </View>
  );
}

/** Its label beside its value; above it at the larger text sizes, where two columns leave no room. */
function AskRow({ field: f }: { field: AskField }) {
  const t = useTheme();
  const { fontScale } = useWindowDimensions();
  const [all, setAll] = useState(false);
  const first = firstOf(f.values);
  const shown = all ? f.values : first;
  const left = f.values.length - first.length;
  return (
    <View style={fontScale > 1.4 ? styles.field : styles.askRow}>
      <Text style={[type.subhead, { color: t.secondary }, fontScale > 1.4 ? undefined : { width: 76 * fontScale }]}>{f.label}</Text>
      <View style={styles.askValue}>
        {f.values.length > 1 ? (
          <Text style={[type.subhead, { color: t.label }]}>
            {shown.map((v, i) => (
              <Text key={i}>
                {i === 0 ? null : ", "}
                <Exact text={v} />
              </Text>
            ))}
          </Text>
        ) : (
          f.values.map((v) => <AskValue key={v} label={f.label} text={v} />)
        )}
        {left === 0 ? null : <More all={all} more={`and ${String(left)} more`} onPress={() => setAll(!all)} />}
        {f.from === undefined ? null : (
          <Text style={[type.subhead, { color: t.secondary }]}>
            from <Exact text={f.from} />
          </Text>
        )}
        {f.missing === undefined ? null : <Text style={[type.subhead, { color: t.secondary }]}>{f.missing}</Text>}
      </View>
    </View>
  );
}

/** One text as written, its start alone while it is long. A long press copies all of it. */
function AskValue({ label, text, lines = false }: { label: string; text: string; lines?: boolean }) {
  const t = useTheme();
  const { copied, copy } = useCopy(text);
  const [all, setAll] = useState(false);
  const start = textStart(text);
  return (
    <>
      <Pressable onLongPress={copy} delayLongPress={300} accessibilityHint="Touch and hold to copy it exactly">
        <Text style={[type.subhead, { color: t.label }]}>
          <Exact text={all ? text : (start ?? text)} lines={lines} />
          {start === undefined || all ? null : "\u00a0…"}
        </Text>
        {copied ? <Text style={[type.footnote, { color: t.secondary }]}>{label}, Copied</Text> : null}
      </Pressable>
      {start === undefined ? null : <More all={all} more="Show all" onPress={() => setAll(!all)} />}
    </>
  );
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

/**
 * A field's value, exactly: a command word by word, each its own left-to-right isolate so a right-to-left word can't
 * swap the order its neighbours read in; machine text left to right; the asker's words and a body as their own words
 * decide.
 */
function Value({ field: f }: { field: ApprovalField }) {
  if (f.words !== undefined) {
    return f.words.map((w, i) => (
      <Text key={i}>
        {i === 0 ? null : " "}
        <Exact text={w} lines={f.lines === true} ltr />
      </Text>
    ));
  }
  if (f.prose === true) return <WithCode text={f.value} />;
  return <Exact text={f.value} lines={f.lines === true} ltr={f.mono === true || f.lines !== true} />;
}

/** `text` in its own isolate, each hidden character as its mark. Inside a <Text>. */
export function Exact({ text, lines = false, ltr = false }: { text: string; lines?: boolean; ltr?: boolean }) {
  return <Runs runs={exactRuns(text, { lines, ltr })} />;
}

/** The asker's own words (why) with their `code` spans drawn in monospace. Never for what goes out: that shows as is. */
function WithCode({ text }: { text: string }) {
  // The whole in one isolate, as Exact's, with each part's marks inside it.
  const parts = text.split(/(`[^`\n]+`)/u);
  return (
    <>
      {FSI}
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <Text key={i} style={styles.inlineCode}>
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

function Runs({ runs }: { runs: readonly Run[] }) {
  const t = useTheme();
  return runs.map((r, i) =>
    r.mark ? (
      <Text key={i} style={[styles.mark, { color: t.label, backgroundColor: t.warningSoft }]}>
        {r.text}
      </Text>
    ) : (
      r.text
    ),
  );
}

const styles = StyleSheet.create({
  head: { flexDirection: "row", alignItems: "center", gap: space.md },
  who: { flex: 1, gap: 1 },
  whoTop: { flexDirection: "row", alignItems: "baseline", gap: space.sm },
  grow: { flex: 1 },
  risk: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 5, paddingHorizontal: 9, paddingVertical: 4, borderRadius: 8 },
  riskText: { fontWeight: "600" },
  fields: { gap: space.md },
  field: { gap: 2 },
  ask: { gap: space.sm },
  askRow: { flexDirection: "row", gap: space.md },
  askValue: { flex: 1, gap: 2 },
  askText: { marginTop: space.xs, paddingTop: space.md, borderTopWidth: StyleSheet.hairlineWidth, gap: 4 },
  more: { alignSelf: "flex-start" },
  moreWords: { textDecorationLine: "underline" },
  mono: { fontFamily: mono, fontSize: 14, lineHeight: 19 },
  inlineCode: { fontFamily: mono, fontSize: 14 },
  mark: { fontFamily: mono, fontSize: 12, fontWeight: "600" },
  details: { flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", minHeight: 28 },
  page: { padding: space.lg, gap: space.lg },
  actions: { flexDirection: "row", gap: space.md, marginTop: space.xs },
  // Centered on one line; a longer one wraps beside its symbol, which stays on the first line.
  outcome: { flexDirection: "row", alignItems: "flex-start", justifyContent: "center", gap: 5, marginVertical: space.sm, paddingHorizontal: space.xl },
  outcomeText: { flexShrink: 1 },
});
