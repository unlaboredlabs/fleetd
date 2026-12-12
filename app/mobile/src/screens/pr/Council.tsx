// A PR's review as one verdict, as the desktop's PR page draws it (its words are the desktop's, councilWords.ts): the
// line a person reads, a chip per model (✓ or ✗), when the review stopped for a person why in one line and the
// choices, then what must be fixed (fixed ones marked so), what became a follow-up task, and the notes, folded.
import { useState } from "react";
import { Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { choiceWords, councilGroups, laneName, laneWords, placeOf, type CouncilGroup, type PrCouncil, type PrCouncilChoice, type PrCouncilFinding } from "../../desktop";
import { space, type, useTheme } from "../../theme";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/Icon";
import { haptics } from "../../ui/haptics";
import { Symbol } from "../manage/parts";
import { findingMeta, roundWords } from "./model";

export function Council({
  council,
  choosing,
  chosen,
  onChoose,
}: {
  council: PrCouncil;
  /** The choice on its way to the workspace, if any. */
  choosing: string | null;
  /** The choice the workspace took, until the PR's record says what came of it. */
  chosen: PrCouncilChoice | null;
  /** Undefined while the workspace isn't reachable: the choices show, but can't be made. */
  onChoose: ((choice: PrCouncilChoice) => void) | undefined;
}) {
  const t = useTheme();
  const groups = councilGroups(council.findings);
  const needsYou = council.verdict === "needs-you";
  return (
    <View style={styles.council}>
      <View style={styles.head}>
        <Text style={[type.footnote, styles.grow, { color: t.secondary }]} accessibilityRole="header">
          Review
        </Text>
        <Text style={[type.footnote, styles.tabular, { color: t.secondary }]}>{roundWords(council)}</Text>
      </View>
      <View style={[styles.rule, { backgroundColor: t.separator }]} />
      <Text style={[type.headline, { color: needsYou ? t.warning : t.label }]} testID="pr-verdict">
        {council.line}
      </Text>
      {council.lanes.length === 0 ? null : (
        <View style={styles.lanes} accessibilityLabel="Reviewers">
          {council.lanes.map((l, slot) => (
            <View key={l.taskId ?? slot} style={[styles.lane, { backgroundColor: t.fillQuiet }]} accessible accessibilityLabel={`${laneName(l)}: ${laneWords(l)}`}>
              {l.verdict === "approved" ? (
                <Symbol ios="checkmark" android="check" size={11} color={t.label} weight="semibold" />
              ) : l.verdict === "blocked" ? (
                <Symbol ios="xmark" android="close" size={11} color={t.danger} weight="semibold" />
              ) : (
                <View style={[styles.wait, { borderColor: t.tertiary }]} />
              )}
              <Text style={[type.footnote, { color: t.label }]}>{laneName(l)}</Text>
            </View>
          ))}
        </View>
      )}

      {council.ask === undefined ? null : (
        <View style={[styles.ask, { backgroundColor: t.warningSoft }]} accessibilityLabel="Review limit">
          <Text style={[type.subhead, { color: t.label }]}>{council.ask.why}</Text>
          {chosen !== null ? (
            <Text style={[type.subhead, { color: t.secondary }]}>{`${choiceWords(chosen)}: done.`}</Text>
          ) : (
            <View style={styles.choices}>
              {council.ask.choices.map((choice, i) => (
                <Button
                  key={choice.id}
                  label={choiceWords(choice)}
                  kind={i === 0 ? "filled" : "tinted"}
                  size="small"
                  busy={choosing === choice.id}
                  disabled={onChoose === undefined || (choosing !== null && choosing !== choice.id)}
                  onPress={() => onChoose?.(choice)}
                />
              ))}
            </View>
          )}
        </View>
      )}

      {groups.map((g) => (g.bucket === "note" ? <Notes key={g.bucket} group={g} /> : <Group key={g.bucket} group={g} />))}
    </View>
  );
}

function GroupHead({ title, count }: { title: string; count: number }) {
  const t = useTheme();
  return (
    <View style={styles.groupHead}>
      <Text style={[type.subhead, styles.strong, { color: t.label }]} accessibilityRole="header">
        {title}
      </Text>
      <Text style={[type.subhead, styles.tabular, { color: t.secondary }]}>{String(count)}</Text>
    </View>
  );
}

function Group({ group }: { group: CouncilGroup }) {
  return (
    <View style={styles.group}>
      <GroupHead title={group.title} count={group.findings.length} />
      {group.findings.map((f, i) => (
        <Finding key={`${f.path ?? ""}:${String(f.line ?? "")}\u0000${String(i)}`} f={f} />
      ))}
    </View>
  );
}

/** Notes, folded: a row with their count until tapped. */
function Notes({ group }: { group: CouncilGroup }) {
  const t = useTheme();
  const [open, setOpen] = useState(false);
  if (open) return <Group group={group} />;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${group.title}, ${String(group.findings.length)}`}
      accessibilityState={{ expanded: false }}
      onPress={() => {
        haptics.tap();
        setOpen(true);
      }}
      style={({ pressed }) => [styles.groupHead, styles.folded, pressed && styles.pressed]}
      testID="pr-notes"
    >
      <Text style={[type.subhead, styles.strong, { color: t.label }]}>{group.title}</Text>
      <Text style={[type.subhead, styles.grow, styles.tabular, { color: t.secondary }]}>{String(group.findings.length)}</Text>
      <Icon name="chevronDown" size={13} color={t.tertiary} weight="semibold" />
    </Pressable>
  );
}

function Finding({ f }: { f: PrCouncilFinding }) {
  const t = useTheme();
  const fixed = f.state === "fixed";
  const meta = findingMeta(f);
  const proof = meta.proof;
  // VoiceOver reads the full path; the screen shows the file's name and line.
  const place = placeOf(f);
  const label = [fixed ? `Fixed: ${f.claim}` : f.claim, place?.full, ...meta.parts.slice(place === undefined ? 0 : 1).map((p) => p.text)].filter((w) => w !== undefined && w !== "").join(", ");
  const body = (
    <>
      <View style={styles.mark}>
        {f.bucket === "followup" ? (
          <Symbol ios="arrow.turn.down.right" android="subdirectory_arrow_right" size={12} color={t.secondary} />
        ) : fixed ? (
          <Symbol ios="checkmark" android="check" size={12} color={t.secondary} weight="semibold" />
        ) : (
          <View style={[styles.dot, { backgroundColor: f.bucket === "must" ? t.danger : t.tertiary }]} />
        )}
      </View>
      <View style={styles.grow}>
        <Text style={[type.subhead, { color: fixed ? t.secondary : t.label }]}>{f.claim}</Text>
        {meta.parts.length === 0 ? null : (
          <Text style={[type.footnote, { color: t.secondary }]}>
            {meta.parts.map((p, i) => (
              <Text key={i}>
                {i === 0 ? "" : " · "}
                <Text style={p.link === true ? { color: t.link } : undefined}>{p.text}</Text>
              </Text>
            ))}
          </Text>
        )}
      </View>
    </>
  );
  return proof === undefined ? (
    <View style={styles.finding} accessible accessibilityLabel={label}>
      {body}
    </View>
  ) : (
    <Pressable accessibilityRole="link" accessibilityLabel={label} accessibilityHint="Opens the failing test" onPress={() => void Linking.openURL(proof)} style={({ pressed }) => [styles.finding, pressed && styles.pressed]}>
      {body}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  council: { gap: space.md },
  head: { flexDirection: "row", alignItems: "baseline" },
  rule: { height: StyleSheet.hairlineWidth, marginTop: -space.sm },
  grow: { flex: 1 },
  strong: { fontWeight: "600" },
  tabular: { fontVariant: ["tabular-nums"] },
  lanes: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  lane: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8 },
  wait: { width: 9, height: 9, borderRadius: 4.5, borderWidth: 1.5 },
  ask: { gap: space.md, padding: space.md, borderRadius: 12 },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  group: { gap: space.sm, marginTop: space.sm },
  groupHead: { flexDirection: "row", alignItems: "center", gap: space.sm },
  folded: { marginTop: space.sm, minHeight: 32 },
  pressed: { opacity: 0.5 },
  finding: { flexDirection: "row", gap: space.sm },
  mark: { width: 16, height: 20, alignItems: "center", justifyContent: "center" },
  dot: { width: 6, height: 6, borderRadius: 3 },
});
