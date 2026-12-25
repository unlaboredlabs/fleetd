// The card a bot posts to propose a new one: the new bot itself, large on a flat tint of its own color, its name, what
// it is (New bot, or New bot on its GitHub repo) and Create, Not now and Details. It stays the same card however it
// went: a line, or Open, takes the buttons' place in a row of the same height, so nothing in the chat moves. What is
// made exactly (its folder and computer too) is in Details, a sheet. The bot is drawn from the id it will have
// (botLookOf), so the one you meet here is the one you get; a card from an older workspace has none, and shows a plain
// silhouette rather than a face that would change. A press taps; the success buzz waits for the hub's yes.
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { hostOf, repoText, BODY, botCardWords, botDetails, botLookOf, botStageWords, CROP, HIDDEN_WARNING, hasHidden, marked, paintOf, proposal, type BotStage, type Proposal } from "../desktop";
import { useHub, type RootParams } from "../hubContext";
import { botCard, botItemNow } from "../lists";
import { COLUMN, shape, space, TOUCH, type, useTheme } from "../theme";
import { useAnnounceChange } from "../ui/announce";
import { Being } from "../ui/Being";
import { Button } from "../ui/Button";
import { GithubMark } from "../ui/GithubMark";
import { Exact } from "../ui/Exact";
import { haptics } from "../ui/haptics";
import { Icon } from "../ui/Icon";
import { PRESSED_OPACITY } from "../ui/motion";
import { useFontScale, usePaneWidth } from "../ui/pane";
import { Field } from "./ApprovalCard";
import { machineName } from "./manage/model";
import { sheetOptions } from "./manage/parts";

/** The bot's own side, beside the words, less where the room is short; and, over the words at large text, its height. */
const STAGE = 118;
const STAGE_NARROW = 100;
const STAGE_OVER = 136;
/** The bot, larger than its stage shows: it stands behind the stage's lower edge, as in a portrait. */
const BOT = 0.94;
const SUNK = 0.19;
/** The room its three buttons take side by side: their padding and gaps, and their words, which grow with the text. */
const ACTS = 62;
const ACTS_WORDS = 152;
/** The words' own padding, each side. */
const PAD = 14;
/** The stage: the bot's own color at 18% over the card's, as its paint is one flat "#rrggbb". */
const TINT = "2E";

export function BotCard({
  made,
  stage,
  answering,
  settled,
  forbidden,
  percent,
  by,
  other,
  onAnswer,
  onDetails,
  onOpen,
}: {
  made: Proposal;
  stage: BotStage;
  /** Their answer is on its way, or the link dropped before the hub said it came. */
  answering: boolean;
  /** Answered from elsewhere, which its message is about to say. */
  settled: boolean;
  /** This person may not answer it, as the hub said when they tried. */
  forbidden: boolean;
  /** How far its repo's clone is, when known. */
  percent: number | undefined;
  /** Who said yes or no, on a workspace of several. */
  by?: string | undefined;
  /** Whom it waits on, when that is someone else. */
  other?: string | undefined;
  /** Whether the hub took it, and what to say if not. */
  onAnswer: (decision: "approve" | "deny") => Promise<{ readonly ok: boolean; readonly problem: { readonly title: string; readonly text: string } | undefined }>;
  onDetails: () => void;
  /** Opens the bot it made; undefined while there is none here (it was deleted since). */
  onOpen: (() => void) | undefined;
}) {
  const t = useTheme();
  const fontScale = useFontScale();
  // Once its buttons don't fit beside the bot, it stands over the words, which take the card's whole width; once they
  // don't fit there either, each takes a line of its own.
  const spare = Math.min(usePaneWidth() - 2 * PAD, COLUMN) - 2 * PAD - ACTS - ACTS_WORDS * fontScale;
  const width = spare < STAGE ? STAGE_NARROW : STAGE;
  const over = spare < width;
  const stacked = spare < 0;
  // The stacked buttons' height, kept once they are answered: one line in their place would shorten the card.
  const [kept, setKept] = useState(0);
  // What this person just pressed, till the hub answers: the card says it at once.
  const [pressed, setPressed] = useState<"approve" | "deny" | undefined>(undefined);
  useEffect(() => {
    if (!answering) setPressed(undefined);
  }, [answering]);
  const held = answering || settled;
  const now: BotStage = answering && pressed === "approve" && stage === "waiting" ? "creating" : stage;
  const words = now === "waiting" ? (forbidden ? botCardWords.forbidden : "") : botStageWords(now, made.repo, percent, by);
  // Its stage alone, never each percent.
  const said = now === "waiting" ? words : botStageWords(now, made.repo, undefined, by);
  useAnnounceChange(said === "" ? undefined : said);
  const asks = now === "waiting" && !forbidden;
  const answer = (decision: "approve" | "deny") => {
    haptics.tap();
    setPressed(decision);
    void onAnswer(decision).then(({ ok, problem }) => {
      if (ok) return decision === "approve" ? haptics.success() : haptics.firm();
      haptics.warning();
      if (problem !== undefined) Alert.alert(problem.title, problem.text);
    });
  };
  const details = () => {
    haptics.select();
    onDetails();
  };
  return (
    // Made anew when it turns: the native layout keeps the other way's width after a text size changes, and Details ran off the edge.
    <View key={over ? "over" : "beside"} style={[styles.card, over && styles.cardOver, { backgroundColor: t.surface }]}>
      <Stage made={made} stage={now} size={(over ? STAGE_OVER : width) * BOT} style={over ? styles.stageOver : { width }} />
      <View style={[styles.side, over && styles.sideOver]}>
        <View accessible accessibilityRole="header" accessibilityLabel={`${marked(made.title)}, ${made.repo === undefined ? "new bot" : `new bot on ${marked(repoText(made.repo))}`}`}>
          <Text style={[type.title3, { color: t.label }]} numberOfLines={over ? undefined : 3}>
            <Exact text={made.title} />
          </Text>
          <View style={styles.kind}>
            <Text style={[type.subhead, { color: t.secondary }]}>{made.repo === undefined ? "New bot" : "New bot on"}</Text>
            {made.repo === undefined ? null : <Repo repo={made.repo} />}
          </View>
          {asks && other !== undefined ? <Text style={[type.subhead, styles.waits, { color: t.secondary }]}>{`Waiting on ${other}`}</Text> : null}
        </View>
        <View style={[styles.acts, stacked && styles.actsStacked, stacked && !asks && { minHeight: kept }]} onLayout={stacked && asks ? (e) => setKept(e.nativeEvent.layout.height) : undefined}>
          {asks ? (
            <>
              <Button label={botCardWords.yes} size="small" disabled={held} onPress={() => answer("approve")} />
              <Quiet label={botCardWords.no} flush={stacked} disabled={held} onPress={() => answer("deny")} />
            </>
          ) : now === "created" && onOpen !== undefined ? (
            <Button label={botCardWords.open} size="small" onPress={onOpen} />
          ) : (
            <View style={styles.said} accessible accessibilityLabel={words}>
              {now === "creating" ? <ActivityIndicator size="small" color={t.secondary} /> : null}
              <Text style={[type.subhead, styles.saidText, { color: t.secondary }]} numberOfLines={stacked ? undefined : 2}>
                {words}
              </Text>
            </View>
          )}
          <Quiet label={botCardWords.details} flush={stacked} end={!stacked} onPress={details} />
        </View>
      </View>
    </View>
  );
}

/** The new bot, larger than its place and standing behind its lower edge; a plain silhouette when its look isn't known. */
function Stage({ made, stage, size, style }: { made: Proposal; stage: BotStage; size: number; style: object }) {
  const t = useTheme();
  const look = made.projectId === undefined ? undefined : botLookOf(made.projectId);
  const paint = look === undefined ? undefined : paintOf(look.color, t.dark);
  const gone = stage === "declined" || stage === "withdrawn" || stage === "expired" || stage === "failed";
  return (
    <View style={[styles.stage, style, { backgroundColor: paint === undefined ? t.fillQuiet : `${paint.body}${TINT}` }]} accessible={false} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
      <View style={{ marginBottom: -size * SUNK }}>
        {look === undefined ? (
          <Svg width={size} height={size} viewBox={`${String(CROP.x)} ${String(CROP.y)} ${String(CROP.w)} ${String(CROP.w)}`}>
            <Path d={BODY} fill={t.tertiary} />
          </Svg>
        ) : (
          <Being state={gone ? "asleep" : stage === "creating" ? "working" : "idle"} size={size} color={look.color} shape={look.shape} />
        )}
      </View>
    </View>
  );
}

const Repo = ({ repo }: { repo: string }) => {
  const t = useTheme();
  const fontScale = useFontScale();
  return (
    <View style={styles.repo}>
      {hostOf(repo).id === "github" ? (
        <View style={{ height: type.subhead.lineHeight * fontScale, justifyContent: "center" }}>
          <GithubMark size={14 * fontScale} color={t.label} />
        </View>
      ) : null}
      <Text style={[type.subhead, styles.repoName, { color: t.label }]}>
        <Exact text={repoText(repo)} ltr />
      </Text>
    </View>
  );
};

/** A quiet word to press, its target the row's whole height; flush on a line of its own. */
function Quiet({ label, end = false, flush = false, disabled = false, onPress }: { label: string; end?: boolean; flush?: boolean; disabled?: boolean; onPress: () => void }) {
  const t = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={({ pressed }) => [styles.quiet, end && styles.quietEnd, flush && styles.quietFlush, pressed && { opacity: PRESSED_OPACITY }]}>
      <Text style={[type.subhead, { color: disabled ? t.tertiary : t.secondary }]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

/** All that creating it makes, word for word: its whole name, its repo, its folder, its computer and who can open it, as it is now. */
export function BotDetails({ navigation, route }: NativeStackScreenProps<RootParams, "BotDetails">) {
  const t = useTheme();
  const { paired, state } = useHub();
  // As its chat has it now: placed on another computer, or failed, while this is open.
  const item = botItemNow(state, route.params.key, route.params.item);
  const preview = item.permission?.preview;
  const made = useMemo(() => (preview === undefined ? undefined : proposal(preview)), [preview]);
  const now = made === undefined ? undefined : botCard(item, made, state);
  useLayoutEffect(() => navigation.setOptions(sheetOptions(t, () => navigation.goBack(), undefined)), [navigation, t]);
  if (made === undefined || now === undefined) return null;
  const rows = botDetails(made, machineName(state.machines, made.machineId, paired.cloud === true), now.stage, now.why);
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" style={{ backgroundColor: t.grouped }} contentContainerStyle={styles.page}>
      {rows.some((r) => hasHidden(r.value)) ? (
        <View style={styles.hidden}>
          <Icon name="hidden" size={14} color={t.warning} weight="semibold" />
          <Text style={[type.subhead, styles.saidText, { color: t.label }]}>{HIDDEN_WARNING}</Text>
        </View>
      ) : null}
      <View style={[styles.rows, { backgroundColor: t.cell }]}>
        {rows.map((r) => (
          <Field key={r.label} field={{ label: r.label, value: r.value, mono: r.code === true }} />
        ))}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  card: { flexDirection: "row", alignSelf: "stretch", maxWidth: COLUMN, borderRadius: shape.card, borderCurve: "continuous", overflow: "hidden" },
  cardOver: { flexDirection: "column" },
  stage: { alignItems: "center", justifyContent: "flex-end", overflow: "hidden" },
  stageOver: { height: STAGE_OVER },
  side: { flex: 1, minWidth: 0, paddingTop: PAD, paddingHorizontal: PAD, paddingBottom: space.xs, gap: space.sm, justifyContent: "space-between" },
  sideOver: { flex: 0 },
  kind: { flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", columnGap: 5, marginTop: 1 },
  waits: { marginTop: space.xs },
  repo: { flexDirection: "row", alignItems: "flex-start", gap: 5, maxWidth: "100%" },
  repoName: { flexShrink: 1, fontWeight: "500" },
  acts: { flexDirection: "row", alignItems: "center", minHeight: TOUCH, columnGap: space.xs },
  actsStacked: { flexDirection: "column", alignItems: "flex-start" },
  said: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 },
  saidText: { flexShrink: 1 },
  quiet: { minHeight: TOUCH, minWidth: TOUCH, justifyContent: "center", paddingHorizontal: 10 },
  quietEnd: { alignItems: "flex-end", marginLeft: "auto", paddingLeft: 6, paddingRight: 0 },
  quietFlush: { paddingHorizontal: 0 },
  page: { padding: space.lg, gap: space.lg },
  rows: { borderRadius: shape.group, borderCurve: "continuous", padding: space.lg, gap: space.lg },
  hidden: { flexDirection: "row", alignItems: "center", gap: space.sm },
});
