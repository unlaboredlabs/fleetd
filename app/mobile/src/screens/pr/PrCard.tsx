// A PR's card in a chat: its title and number, then one quiet line read live from the workspace (pr_get), as the
// desktop's card: where it is, its checks, its review's short verdict ("Approved by 3 · 1 follow-up"), "Needs you ·
// same finding twice" in amber, with the first choice under it. Tapping it opens the PR (Pr.tsx); a failed read
// leaves the card as it was, never the chat.
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { choiceWords, type PrGetOutput } from "../../desktop";
import { useHub } from "../../hubContext";
import { space, type, useTheme } from "../../theme";
import { Button } from "../../ui/Button";
import { Card } from "../../ui/Card";
import { haptics } from "../../ui/haptics";
import { Icon } from "../../ui/Icon";
import { useRead } from "../manage/parts";
import { choose, readPr } from "./api";
import { cardFacts, titleOf } from "./model";

export function PrCard({ repo, number, title, onOpen }: { repo: string; number: number; title: string | undefined; onOpen: () => void }) {
  const t = useTheme();
  const { session, state } = useHub();
  const read = useRead(() => readPr(session, repo, number), [session, repo, number]);
  const got: PrGetOutput | undefined = read.value?.ok === true ? read.value.value : undefined;
  const facts = got === undefined ? undefined : cardFacts(got.pr);
  const [choosing, setChoosing] = useState(false);
  const first = facts?.choice;
  return (
    <Pressable accessibilityRole="button" accessibilityHint="Opens the pull request" onPress={onOpen} style={styles.blockCard}>
      {({ pressed }) => (
        <Card style={[styles.card, pressed && styles.pressed]}>
          <View style={styles.top}>
            <View style={[styles.tile, { backgroundColor: t.success }]}>
              <Icon name="pr" size={18} color="#FFFFFF" weight="semibold" />
            </View>
            <View style={styles.grow}>
              <Text style={[type.subhead, styles.strong, { color: t.label }]} numberOfLines={2}>
                {titleOf(got?.pr.title, title, number)}
              </Text>
              <Text style={[type.footnote, { color: t.secondary }]} numberOfLines={1}>
                {repo} #{number}
              </Text>
            </View>
            <Icon name="chevron" size={14} color={t.tertiary} weight="semibold" />
          </View>
          {facts === undefined ? null : (
            <Text style={[type.footnote, { color: t.secondary }]} numberOfLines={2} testID="pr-card-facts">
              {facts.parts.map((f, i) => (
                <Text key={i} style={f.tone === "warning" ? { color: t.warning } : f.tone === "danger" ? { color: t.danger } : undefined}>
                  {i === 0 ? "" : " · "}
                  {f.text}
                </Text>
              ))}
            </Text>
          )}
          {first === undefined || state.hub.phase !== "live" ? null : (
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
        </Card>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  blockCard: { alignSelf: "stretch", marginVertical: 2 },
  card: { paddingVertical: space.md, gap: space.sm },
  top: { flexDirection: "row", alignItems: "center", gap: space.md },
  tile: { width: 32, height: 32, borderRadius: 8, alignItems: "center", justifyContent: "center" },
  grow: { flex: 1 },
  strong: { fontWeight: "600" },
  pressed: { opacity: 0.7 },
  choice: { flexDirection: "row" },
});
