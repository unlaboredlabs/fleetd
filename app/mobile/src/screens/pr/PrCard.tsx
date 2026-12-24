// A PR's card in a chat: its title and number, then one quiet line read live from the workspace (pr_get), as the
// desktop's card: where it is, its checks, its review's short verdict ("Approved by 3 · 1 follow-up"), "Needs you ·
// same finding twice" in amber, with the first choice under it, and Merge under one that is theirs to merge. Tapping it opens the PR (Pr.tsx); a failed read
// leaves the card as it was, never the chat.
import { memo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { repoText, choiceWords, type PrGetOutput } from "../../desktop";
import { useHubSelect, useSession } from "../../hubContext";
import { shape, space, type, useTheme } from "../../theme";
import { Button } from "../../ui/Button";
import { Card } from "../../ui/Card";
import { haptics } from "../../ui/haptics";
import { Icon } from "../../ui/Icon";
import { errorWords, useRead } from "../manage/parts";
import { choose, merge, peekPr, readPr } from "./api";
import { useMoves } from "./useMoves";
import { cardFacts, titleOf } from "./model";

export const PrCard = memo(function PrCard({ repo, number, title, onOpen }: { repo: string; number: number; title: string | undefined; onOpen: () => void }) {
  const t = useTheme();
  const session = useSession();
  const live = useHubSelect((s) => s.hub.phase === "live");
  const read = useRead(
    () => readPr(session, repo, number),
    [session, repo, number],
    () => peekPr(session, repo, number),
  );
  const got: PrGetOutput | undefined = read.value?.ok === true ? read.value.value : undefined;
  const facts = got === undefined ? undefined : cardFacts(got.pr);
  const [choosing, setChoosing] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  useMoves(session, repo, number, read.reload);
  const first = facts?.choice;
  return (
    <Pressable accessibilityRole="button" accessibilityHint="Opens the pull request" onPress={onOpen} style={styles.blockCard}>
      {({ pressed }) => (
        <Card style={[styles.card, pressed && styles.pressed]}>
          <View style={styles.top}>
            <View style={[styles.tile, { backgroundColor: t.fillQuiet }]}>
              <Icon name="pr" size={18} color={t.label} weight="semibold" />
            </View>
            <View style={styles.grow}>
              <Text style={[type.subhead, styles.strong, { color: t.label }]} numberOfLines={2}>
                {titleOf(got?.pr.title, title, number)}
              </Text>
              <Text style={[type.footnote, { color: t.secondary }]} numberOfLines={1}>
                {repoText(repo, ` #${number}`)}
              </Text>
            </View>
            <Icon name="chevron" size={14} color={t.tertiary} weight="semibold" />
          </View>
          {facts === undefined ? null : (
            <Text style={[type.footnote, { color: t.quiet }]} numberOfLines={1} testID="pr-card-facts">
              {facts.parts.map((fact) => fact.text).join(", ").replace(/ · /gu, ", ")}
            </Text>
          )}
          {first === undefined || !live ? null : (
            <View style={styles.choice}>
              <Button
                label={choiceWords(first)}
                size="small"
                busy={choosing}
                onPress={() => {
                  haptics.tap();
                  setChoosing(true);
                  void choose(session, repo, number, first.id).then((r) => {
                    setChoosing(false);
                    if (r.ok) haptics.success();
                    else haptics.warning();
                    read.reload();
                  });
                }}
              />
            </View>
          )}
          {facts?.merge !== true || !live ? null : (
            <View style={styles.choice}>
              <Button
                label="Merge"
                size="small"
                busy={choosing}
                onPress={() => {
                  haptics.tap();
                  setChoosing(true);
                  setRefused(null);
                  void merge(session, repo, number).then((r) => {
                    setChoosing(false);
                    if (r.ok) haptics.success();
                    else {
                      haptics.warning();
                      setRefused(`Not merged: ${errorWords(r.error)}`);
                    }
                    read.reload();
                  });
                }}
              />
            </View>
          )}
          {refused === null ? null : (
            <Text style={[type.footnote, { color: t.danger }]} accessibilityRole="alert">
              {refused}
            </Text>
          )}
        </Card>
      )}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  blockCard: { alignSelf: "stretch", marginVertical: 2 },
  card: { paddingVertical: space.md, gap: space.sm },
  top: { flexDirection: "row", alignItems: "center", gap: space.md },
  tile: { width: 32, height: 32, borderRadius: shape.tile, borderCurve: "continuous", alignItems: "center", justifyContent: "center" },
  grow: { flex: 1 },
  strong: { fontWeight: "600" },
  pressed: { opacity: 0.7 },
  choice: { flexDirection: "row" },
});
