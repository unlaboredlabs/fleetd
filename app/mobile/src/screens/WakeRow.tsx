// The bot in the reply's place, the desktop's own (screens/chat/WakeRow.tsx, its shared/wake.ts): from your send, and
// for as long as its lead works (but while its reply's words stream in where it sat), the bot at the thread's end with
// one quiet line beside it: what the lead does now in plain words (shared/steps.ts:
// "Editing index.html"), a light passing through them while it is at it (ui/Shimmer.tsx), and a clock only past a minute of nothing but thinking. A tap opens Recent Steps. While the lead can't take it, one plain line instead says why (a usage pause with Resume beside it); a start that never came, that it didn't start, with Restart Lead beside it. A cloud bot asleep arrives asleep, stirs, and wakes with its computer's steps, one quiet word
// beside it that rises out as the next rises in (Swap; ui/motion.ts swapLeave). A failed try slumps, with the
// whole reason, when it tries again by itself, and a Try again that goes at once when tapped; a tap that starts
// nothing says why beside it. At the thread's newest end, under the last message, only while your
// message waits on a reply (shared/wake.ts chatWake), in a slot that comes with your message and that the reply takes
// (WakeSlot; its timing, shared/wakeHold.ts).
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { useEffect, useState, type ReactNode } from "react";
import { AppState, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import {
  activityLabel,
  askedAt,
  atWork,
  leadLaneId,
  needsModel,
  plainStep,
  restartNote,
  resumeNote,
  RUNNER_ID,
  FLEETD_COMPUTERS,
  settingsPath,
  STIR_MS,
  tryAgainNow,
  lineKey,
  turnClock,
  useSteady,
  waitingFor,
  wakePose,
  wakeWords,
  workingLine,
  type TransientStatus,
  type Wake,
} from "../desktop";
import { shallowEqual, useHubSelect, useSession, type ChatInfoProps, type RootParams } from "../hubContext";
import { waitsOnMe } from "../lists";
import { refOf, type Key } from "../store";
import { codeRuns, leadActivityOf } from "../turn";
import { mono, shape, space, type, useTheme } from "../theme";
import { Avatar, type Pictured } from "../ui/Avatar";
import { useAnnounceChange } from "../ui/announce";
import { haptics } from "../ui/haptics";
import { OpenModels } from "../ui/OpenModels";
import { SWAP_LEAVE_MS, swapInAfter, swapLeave, useReduceMotion } from "../ui/motion";
import { readTurnSteps, TurnStepsReader, type TurnStepsView } from "../turnSteps";
import { Shimmer } from "../ui/Shimmer";
import { restartLead } from "./manage/api";

/** The bot's size in the reply's place: its face reads at a glance, a step under a bubble's line pair. */
const BOT_SIZE = 36;

/** The bot's room kept empty, at its row's own height, until it shows (shared/wakeHold.ts): the thread never moves for it. */
export function WakeSlot() {
  return (
    <View style={styles.row} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <View style={styles.slot} />
    </View>
  );
}

export function WakeRow({
  chatKey,
  wake,
  status,
  title,
  picture,
}: {
  chatKey: Key;
  wake?: Wake | undefined;
  status?: TransientStatus | undefined;
  title: string;
  picture: Pictured | undefined;
}) {
  // A bot that stopped says so in place of a wait, too: nothing it waits for comes until someone ends the stop.
  if (status !== undefined && (wake === undefined || status.stop !== undefined)) {
    return <ActivityStatusRow chatKey={chatKey} status={status} title={title} picture={picture} />;
  }
  if (wake === undefined) return null;
  if (wake.phase === "held" && needsModel(wake.reason)) return <ModelWait title={title} picture={picture} />;
  return <WokenRow chatKey={chatKey} wake={wake} status={status} title={title} picture={picture} />;
}

function ModelWait({ title, picture }: { title: string; picture: Pictured | undefined }) {
  const theme = useTheme();
  const navigation = useNavigation<NavigationProp<RootParams>>();
  const admin = useHubSelect((state) => state.admin);
  const reduce = useReduceMotion();
  return (
    <Animated.View style={styles.row} entering={FadeIn.duration(reduce ? 0 : 360)}>
      <Avatar name={title} size={BOT_SIZE} picture={picture} bot="idle" />
      <Pressable
        style={{ flex: 1 }}
        accessibilityRole={admin ? "button" : "text"}
        disabled={!admin}
        onPress={() => {
          haptics.tap();
          navigation.navigate("Settings", { screen: "ConnectModel" });
        }}
      >
        <Text style={[type.subhead, { color: admin ? theme.link : theme.label }]}>{admin ? "Connect a model to start." : "Ask a workspace owner or admin to connect a model."}</Text>
        <Text style={[type.footnote, { color: theme.secondary }]}>Your message will send automatically.</Text>
      </Pressable>
    </Animated.View>
  );
}

/** Transient `chat.activity` status under the lead's bubble while the lead is idle or after a wait-ending event. */
function ActivityStatusRow({ chatKey, status, title, picture }: { chatKey: Key; status: TransientStatus; title: string; picture: Pictured | undefined }) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const canEnd = useHubSelect((s) => status.stop !== undefined && waitsOnMe(s.chatStates[chatKey], s.me)) === true;
  const pose = status.tone === "danger" ? "error" : "idle";
  // A warning says why and what to do about it: it wraps, where a passing word gives way on one line.
  const color = status.tone === "danger" ? t.danger : status.tone === "warning" ? t.warning : undefined;
  return (
    <Animated.View entering={FadeIn.duration(reduce ? 0 : 280)}>
      <View style={styles.row} accessible={!canEnd} accessibilityRole="text" accessibilityLabel={status.label}>
        <Avatar name={title} size={BOT_SIZE} picture={picture} bot={pose} />
        <View style={styles.words}>
          {color === undefined ? (
            <Swap id={`activity:${status.label}`} reduce={reduce}>
              <Text style={[type.subhead, { color: t.quiet }]} numberOfLines={1}>
                {status.label}
              </Text>
            </Swap>
          ) : (
            <Text style={[type.subhead, { color }]}>{status.label}</Text>
          )}
          {canEnd ? <View style={styles.way}><OpenModels /></View> : null}
        </View>
      </View>
    </Animated.View>
  );
}

function WokenRow({
  chatKey,
  wake,
  status,
  title,
  picture,
}: {
  chatKey: Key;
  wake: Wake;
  status?: TransientStatus | undefined;
  title: string;
  picture: Pictured | undefined;
}) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const [stirred, setStirred] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setStirred(true), STIR_MS);
    return () => clearTimeout(timer);
  }, []);
  const working = atWork(wake);
  // Only for the words that go by the clock: a slow start's, a long thought's, Claude's retries (their plain line comes once they have
  // gone on for a while, RETRY_SAID_MS), a failed start's next try.
  const ticking = wake.phase === "waking" || (wake.phase === "thinking" && wake.since !== undefined) || wake.phase === "failed" || (wake.phase === "working" && wake.retry !== undefined);
  // Timed on the hub's clock, as its start's times are (store.ts skewMs).
  const slice = useHubSelect(
    (state) => ({
      skew: state.skewMs ?? 0,
      activity: leadActivityOf(state, chatKey),
      messages: state.chats[chatKey]?.messages,
      turnSince: state.turnSince[chatKey],
      paused: state.usagePaused?.[chatKey],
      admin: state.admin,
      billingHeld: state.billingHeld?.[leadLaneId(refOf(chatKey))],
    }),
    shallowEqual,
  );
  const skew = slice?.skew ?? 0;
  const [local, setNow] = useState(() => Date.now());
  const now = local + skew;
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  // What the lead does now in plain words, held steady through its short tool calls; a computer's start is wakeWords'.
  // Between named steps, "Thinking" or "Working" as its turn's phase says, held the same way: a phase that flips for a
  // moment (a step with no words of its own between two that have them) waits its gap rather than swapping the line.
  const activity = slice?.activity;
  const step = activity === undefined || activity.kind === "starting" ? undefined : activityLabel(activity);
  const between = wake.phase === "thinking" ? "Thinking" : wake.phase === "working" ? "Working" : undefined;
  const doing = useSteady(step ?? between, step ?? between ?? "", step === undefined);
  // Since when its steps are this turn's; opened mid-turn, since your message it answers.
  const messages = slice?.messages;
  const since = slice?.turnSince ?? (waitingFor(messages, false) ? askedAt(messages) : undefined);
  const reason = wake.phase === "held" && (wake.start || slice?.billingHeld)
    ? { words: `${wake.reason} ${slice?.admin ? `Add a machine on desktop in ${settingsPath(true, "Machines")}.` : "Ask a workspace admin to add a machine."}` }
    : wakeWords(wake, now);
  // Held by its machine's usage pause: Resume beside the line, as the desktop's blocked line has it.
  const paused = slice?.paused;
  const said = reason ?? workingLine(wake, doing, now);
  const atStep = working && reason === undefined && said !== undefined;
  const activityLabelNow = atStep && status !== undefined && status.endsWait !== true ? status.label : undefined;
  const navigation = useNavigation<NavigationProp<RootParams>>();
  // "Writing… 42 words" counts on in place: its line swaps only for the next step, never for each word.
  const key =
    activityLabelNow !== undefined
      ? `activity:${activityLabelNow}`
      : said === undefined
        ? ""
        : said.count === undefined || atStep
          ? lineKey(wake, said.words)
          : "slow";
  return (
    <Animated.View entering={FadeIn.duration(reduce ? 0 : 360)}>
      <View style={styles.row} accessibilityRole="text" accessibilityLabel={activityLabelNow ?? said?.words ?? (wake.phase === "working" || wake.phase === "writing" ? "Working" : "Thinking")}>
        <Avatar name={title} size={BOT_SIZE} picture={picture} bot={wakePose(wake, stirred)} />
        <View style={styles.words}>
          {said === undefined ? null : atStep ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${activityLabelNow ?? plainStep(said.words)}. ${title}’s steps this turn`}
              hitSlop={space.sm}
              onPress={() => {
                haptics.tap();
                navigation.navigate("ChatInfo", { screen: "TurnSteps", params: { key: chatKey, since } });
              }}
              style={({ pressed }) => [styles.line, pressed && { backgroundColor: t.fill }]}
            >
              {({ pressed }) => (
                <Swap id={key} reduce={reduce}>
                  <View style={styles.counted}>
                    <Shimmer still={pressed}>{activityLabelNow !== undefined ? activityLabelNow : <Runs text={said.words} />}</Shimmer>
                    {activityLabelNow !== undefined || said.count === undefined ? null : <Text style={[type.subhead, styles.count, { color: t.tertiary }]}>{`  ${said.count}`}</Text>}
                  </View>
                </Swap>
              )}
            </Pressable>
          ) : (
            <Swap id={key} reduce={reduce}>
              {working || wake.phase === "waking" ? (
                <View style={styles.counted}>
                  <Shimmer>{said.words}</Shimmer>
                  {said.count === undefined ? null : <Text style={[type.subhead, styles.count, { color: t.tertiary }]}>{`  ${said.count}`}</Text>}
                </View>
              ) : (
                <Text style={[type.subhead, { color: wake.phase === "held" ? t.secondary : t.quiet }]} numberOfLines={wake.phase === "held" || wake.phase === "failed" ? undefined : 1}>
                  {said.words}
                </Text>
              )}
            </Swap>
          )}
          {wake.phase === "failed" ? <TryAgain key={`${wake.reason}|${String(wake.retryAt)}`} chatKey={chatKey} /> : null}
          {wake.phase === "unstarted" ? <RestartLead chatKey={chatKey} /> : null}
          {wake.phase === "held" && paused !== undefined ? <ResumeUsage key={paused} machineId={paused} /> : null}
        </View>
      </View>
    </Animated.View>
  );
}

/**
 * Words that give way to the next, the desktop's Swap (screens/chat/WakeRow.tsx): `id` names what they say, and words
 * with a new id rise in as the old rise out (ui/motion.ts swapLeave). The old are drawn here, in the new words' own
 * box and cut short to its width, never where they stood. They leave the tree on a timer of their own, so no frame the phone skipped leaves them behind; a swap
 * during a swap drops the older at once. The same id again (the same step twice, two "Remembered" in a row) swaps
 * nothing.
 */
function Swap({ id, reduce, children }: { id: string; reduce: boolean; children: ReactNode }) {
  const [shown, setShown] = useState<{ id: string; node: ReactNode; old?: { id: string; node: ReactNode } | undefined }>({ id, node: children });
  if (shown.id !== id) setShown({ id, node: children, old: reduce ? undefined : { id: shown.id, node: shown.node } });
  else if (shown.node !== children) setShown({ ...shown, node: children });
  const leaving = shown.old?.id;
  useEffect(() => {
    if (leaving === undefined) return;
    const timer = setTimeout(() => setShown((x) => ({ id: x.id, node: x.node })), SWAP_LEAVE_MS);
    return () => clearTimeout(timer);
  }, [leaving]);
  return (
    <View style={styles.said}>
      <Animated.View key={shown.id} entering={swapInAfter(reduce)}>
        {shown.node}
      </Animated.View>
      {shown.old === undefined ? null : (
        <Animated.View
          key={`old:${shown.old.id}`}
          entering={swapLeave}
          style={styles.leaving}
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          {shown.old.node}
        </Animated.View>
      )}
    </View>
  );
}

/** A step's words, its machine text (a file's name, a site, in backticks: shared/steps.ts) in the mono voice. */
function Runs({ text }: { text: string }) {
  return (
    <>
      {codeRuns(text).map((r, i) =>
        r.code ? (
          <Text key={i} style={styles.code}>
            {r.text}
          </Text>
        ) : (
          r.text
        ),
      )}
    </>
  );
}

/**
 * The turn's last few steps under the row, oldest first, each in plain words with its time into the turn, the one it
 * is on now last and in full voice: read when opened (turnSteps.ts, one read at a time), again as its step moves on and
 * when the link or the app is back. A read that failed says why, with Try again, under the steps it had (none in full
 * voice then, as they may no longer be current); one that comes back empty shows what it does now.
 */
export function TurnSteps({ route }: ChatInfoProps<"TurnSteps">) {
  const { key: chatKey, since } = route.params;
  const activity = useHubSelect((state) => leadActivityOf(state, chatKey));
  const doing = activity === undefined || activity.kind === "starting" ? undefined : activityLabel(activity);
  const now = Date.now() + (useHubSelect((state) => state.skewMs) ?? 0);
  const t = useTheme();
  const session = useSession();
  // The live link itself, not just whether one is live: back from behind, a fresh link can take over from the old one
  // while the phone stays live (client.ts adoptSpare), failing a read that was out on the old one.
  const link = useHubSelect((s) => (s.hub.phase === "live" ? s.hub : undefined));
  const live = link !== undefined;
  const [view, setView] = useState<TurnStepsView>({ t: "reading" });
  const [reader, setReader] = useState<TurnStepsReader>();
  // One reader per turn while the list is open: a new turn starts at "Reading its steps…", never on the last turn's.
  useEffect(() => {
    const r = new TurnStepsReader(() => readTurnSteps(session, refOf(chatKey), since), setView);
    setView(r.view);
    setReader(r);
    return () => r.stop();
  }, [session, chatKey, since]);
  // Read on opening, as its step moves on, and when a link comes back.
  useEffect(() => {
    if (link !== undefined) reader?.want();
  }, [reader, link, doing]);
  // And back from behind: the chat's lane slept (session.ts sleep) while the lead may have run steps and come back to
  // the same words, with the link live throughout.
  useEffect(() => {
    if (reader === undefined || !live) return;
    let was = AppState.currentState;
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active" && was === "background") reader.want();
      was = s;
    });
    return () => sub.remove();
  }, [reader, live]);
  const shown = view.t === "read" ? view.steps : [];
  const stale = view.t === "read" ? view.stale : undefined;
  const why = view.t === "failed" ? view.why : stale;
  const retry = (
    <Pressable
      accessibilityRole="button"
      hitSlop={space.sm}
      onPress={() => {
        haptics.tap();
        reader?.retry();
      }}
    >
      <Text style={[type.footnote, styles.act, { color: t.label }]}>Try again</Text>
    </Pressable>
  );
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={styles.steps}>
      {view.t === "reading" ? (
        <Text style={[type.footnote, { color: t.secondary }]}>Reading its steps…</Text>
      ) : view.t === "failed" ? null : shown.length === 0 && stale === undefined ? (
        <Text style={[type.subhead, { color: t.secondary }]}>{doing === undefined ? "No steps yet" : plainStep(doing)}</Text>
      ) : (
        // Steps whose refresh failed are no longer current: none in full voice, and why under them.
        shown.map((step, i) => (
          <View key={`${String(i)}:${step.text}`} style={styles.step}>
            <Text style={[type.body, styles.stepText, { color: i === shown.length - 1 && stale === undefined ? t.label : t.secondary }]}>
              <Runs text={step.text} />
              {step.failed === undefined ? null : <Text style={{ color: t.quiet }}>{`, ${step.failed}`}</Text>}
            </Text>
            {since === undefined ? null : <Text style={[type.footnote, styles.count, { color: t.tertiary }]}>{turnClock(Math.min(step.at, now) - since)}</Text>}
          </View>
        ))
      )}
      {why === undefined ? null : (
        <View style={styles.step}>
          <Text style={[type.footnote, styles.stepText, { color: t.secondary }]} accessibilityLiveRegion="polite">
            {why}
          </Text>
          {retry}
        </View>
      )}
    </ScrollView>
  );
}

/** Try again: the start's waiting try goes now. A tap that started nothing says why beside it (tryAgainNote). */
function TryAgain({ chatKey }: { chatKey: Key }) {
  const t = useTheme();
  const session = useSession();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string>();
  // VoiceOver hears it as Android's live region does.
  useAnnounceChange(note);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        disabled={busy}
        hitSlop={space.sm}
        onPress={() => {
          haptics.tap();
          setBusy(true);
          setNote(undefined);
          void tryAgainNow(() => session.call("chat_start_now", { projectRef: refOf(chatKey) })).then((said) => {
            setNote(said);
            setBusy(false);
          });
        }}
      >
        <Text style={[type.subhead, styles.act, { color: busy ? t.secondary : t.label }]}>Try again</Text>
      </Pressable>
      {note === undefined ? null : (
        <Text style={[type.subhead, { color: t.secondary }]} accessibilityLiveRegion="polite">
          {note}
        </Text>
      )}
    </>
  );
}

/** Restart Lead, beside a start that never came, and what it came to. */
function RestartLead({ chatKey }: { chatKey: Key }) {
  const t = useTheme();
  const session = useSession();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string>();
  useAnnounceChange(note);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        disabled={busy}
        hitSlop={space.sm}
        onPress={() => {
          haptics.tap();
          setBusy(true);
          setNote(undefined);
          void restartLead(session, refOf(chatKey)).then((r) => {
            setNote(restartNote(r));
            setBusy(false);
          });
        }}
      >
        <Text style={[type.subhead, styles.act, { color: busy ? t.secondary : t.label }]}>Restart Bot</Text>
      </Pressable>
      {note === undefined ? null : (
        <Text style={[type.subhead, { color: t.secondary }]} accessibilityLiveRegion="polite">
          {note}
        </Text>
      )}
    </>
  );
}

/**
 * Resume beside a usage pause: lifts it on the machine now (usage_resume), the desktop's Resume (chat/Resume.tsx). Its
 * outcome in one line under it: how many paused agents were sent "continue", or a refusal in the hub's own words.
 */
function ResumeUsage({ machineId }: { machineId: string }) {
  const t = useTheme();
  const session = useSession();
  const foundName = useHubSelect((s) => s.machines.find((m) => m.machineId === machineId)?.name);
  const name = machineId === RUNNER_ID ? FLEETD_COMPUTERS : (foundName ?? machineId);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string>();
  useAnnounceChange(note);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Resume ${name}: end its pause for usage limits now`}
        disabled={busy}
        hitSlop={space.sm}
        onPress={() => {
          haptics.tap();
          setBusy(true);
          setNote(undefined);
          void session.call("usage_resume", { machineId }).then((r) => {
            setNote(resumeNote(name, r));
            setBusy(false);
          });
        }}
      >
        <Text style={[type.subhead, styles.act, { color: busy ? t.secondary : t.label }]}>{busy ? "Resuming…" : "Resume"}</Text>
      </Pressable>
      {note === undefined ? null : (
        <Text style={[type.subhead, { color: t.secondary }]} accessibilityLiveRegion="polite">
          {note}
        </Text>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: space.sm + 2, paddingTop: space.sm, paddingBottom: space.xs },
  way: { width: "100%", marginTop: space.sm },
  words: { flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: space.sm + 2 },
  said: { flexShrink: 1 },
  // The words leaving: over the new words' box, no wider (cut short with an ellipsis).
  leaving: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, overflow: "hidden" },
  slot: { width: BOT_SIZE, height: BOT_SIZE },
  // A slow start's words and its time, which counts on without the light.
  counted: { flexDirection: "row", alignItems: "baseline", flexShrink: 1 },
  line: { flexDirection: "row", alignItems: "baseline", flexShrink: 1, marginLeft: -space.sm, paddingHorizontal: space.sm, paddingVertical: 2, borderRadius: shape.quote, borderCurve: "continuous" },
  count: { fontVariant: ["tabular-nums"] },
  code: { fontFamily: mono, fontSize: 13 },
  // Under the line, from the words' edge: the bot's width and the gap beside it.
  steps: { padding: space.lg, gap: space.xl },
  step: { flexDirection: "row", alignItems: "baseline", gap: space.md },
  stepText: { flexShrink: 1, flexGrow: 1 },
  act: { fontWeight: "600", fontVariant: ["tabular-nums"] },
});
