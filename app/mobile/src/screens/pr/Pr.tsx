// A PR, pushed from its card in a chat, as the desktop's PR page reads it: its title and where it is on its way to
// main, then State, Checks, Review (the short verdict) and Size (amber over budget), then its review as one verdict
// (Council.tsx) and Open on GitHub at the foot. Reads pr_get; a person's choice when the review stopped for them is
// review_choose, then read again.
import { useCallback, useState } from "react";
import { Linking, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { hostOf, repoText, checksWord, choiceWords, councilOf, findingsWord, reviewerWords, reviewsWord, stateLine, verdictWord, type PrCouncilChoice } from "../../desktop";
import { useHubSelect, useSession, type ChatInfoProps } from "../../hubContext";
import { space, type, useTheme } from "../../theme";
import { Button } from "../../ui/Button";
import { haptics } from "../../ui/haptics";
import { ListRow, ListSection } from "../../ui/List";
import { SkeletonRow } from "../../ui/Skeleton";
import { confirmDestructive, errorWords, useRead } from "../manage/parts";
import { choose, invalidatePr, merge, peekPr, readPr } from "./api";
import { Council } from "./Council";
import { canMerge, githubOf, titleOf } from "./model";
import { ReviewerChange } from "./ReviewerChange";
import { useMoves } from "./useMoves";

export function Pr({ route }: ChatInfoProps<"Pr">) {
  const t = useTheme();
  const session = useSession();
  const live = useHubSelect((s) => s.hub.phase === "live") ?? false;
  const { repo, number } = route.params;
  const read = useRead(
    () => readPr(session, repo, number, true),
    [session, repo, number],
    () => peekPr(session, repo, number),
  );
  const refresh = useCallback(() => {
    invalidatePr(session, repo, number);
    read.reload();
  }, [session, repo, number, read.reload]);
  useMoves(session, repo, number, read.reload);
  const [merging, setMerging] = useState(false);
  const [notMerged, setNotMerged] = useState<string | null>(null);
  const [choosing, setChoosing] = useState<string | null>(null);
  const [chosen, setChosen] = useState<{ choice: PrCouncilChoice; revision: string | undefined } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const got = read.value?.ok === true ? read.value.value : undefined;
  const pr = got?.pr;
  const council = councilOf(pr);
  const revision = council?.ask?.revision;
  const title = titleOf(pr?.title, route.params.title, number);
  const host = hostOf(repo).name;
  const url = githubOf(pr, repo, number);

  const send = async (choice: PrCouncilChoice) => {
    haptics.tap();
    setChoosing(choice.id);
    setError(null);
    const r = await choose(session, repo, number, choice.id, revision);
    setChoosing(null);
    if (!r.ok) {
      haptics.warning();
      setError(`Not sent: ${errorWords(r.error)}`);
      return;
    }
    haptics.success();
    setChosen({ choice, revision });
    read.reload();
  };
  const onMerge = async () => {
    haptics.tap();
    setMerging(true);
    setNotMerged(null);
    const r = await merge(session, repo, number);
    setMerging(false);
    if (r.ok) haptics.success();
    else {
      haptics.warning();
      setNotMerged(`Not merged: ${errorWords(r.error)}`);
    }
    read.reload();
  };
  // Merging with a must-fix open is a person's call on the record: asked once more, as a merge can't be taken back.
  const onChoose = (choice: PrCouncilChoice) =>
    choice.personOnly === true
      ? confirmDestructive({ title: `${choiceWords(choice)}?`, message: "The open finding becomes a follow-up task.", button: choiceWords(choice), onConfirm: () => void send(choice) })
      : void send(choice);

  const shownState = pr === undefined ? undefined : stateLine(pr);
  const checks = pr?.checks === undefined ? undefined : checksWord(pr.checks, pr);
  const review = pr === undefined ? undefined : reviewsWord(pr, got?.reviews);

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.page}
      style={{ backgroundColor: t.bg }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={refresh} tintColor={t.secondary} />}
    >
      <View style={styles.top}>
        <Text style={[type.title2, { color: t.label }]} selectable>
          {title}
        </Text>
        <Text style={[type.subhead, styles.tabular, { color: t.secondary }]}>{repoText(repo, ` #${String(number)}`)}</Text>
      </View>

      {pr === undefined ? (
        read.value?.ok === false ? (
          <Text style={[type.footnote, styles.edge, { color: t.danger }]} accessibilityRole="alert">
            {errorWords(read.value.error)}
          </Text>
        ) : (
          <View style={[styles.skeleton, styles.edge]}>
            <SkeletonRow />
            <SkeletonRow wide={0.4} />
          </View>
        )
      ) : (
        <>
          <ListSection plain>
            {shownState === undefined ? null : <ListRow title="State" value={shownState.word} issue={shownState.tone === "needs-you" ? "warning" : undefined} />}
            {checks === undefined ? null : <ListRow title="Checks" value={checks.text.replace(/ · /gu, ", ")} issue={checks.tone === "failed" ? "danger" : undefined} />}
            {review === undefined ? null : <ListRow title={council === undefined ? "Reviews" : "Review"} value={review.text.replace(/ · /gu, ", ")} issue={review.tone === "needs-you" ? "warning" : review.tone === "failed" ? "danger" : undefined} />}
          </ListSection>
          {canMerge(pr) ? (
            <View style={styles.edge}>
              <Button label="Merge" size="large" busy={merging} disabled={!live} onPress={() => void onMerge()} />
            </View>
          ) : null}
          {notMerged === null ? null : (
            <Text style={[type.footnote, styles.edge, { color: t.danger }]} accessibilityRole="alert">
              {notMerged}
            </Text>
          )}
          {got ? <ReviewerChange key={`${repo}:${number}`} got={got} live={live} refreshing={read.reading || choosing !== null} reload={refresh} /> : null}
          {council === undefined ? null : (
            <View style={styles.council}>
              <Council council={council} choosing={choosing} chosen={council.ask && chosen && chosen.revision === revision ? chosen.choice : null} onChoose={live ? onChoose : undefined} />
              {error === null ? null : (
                <Text style={[type.footnote, styles.sent, { color: t.danger }]} accessibilityRole="alert">
                  {error}
                </Text>
              )}
            </View>
          )}
          {got && got.reviews.length > 0 ? (
            <ListSection plain header={council === undefined ? "Reviews" : `${host} reviews`}>
              {got.reviews.map((r, i) => (
                <ListRow key={`${r.at}:${i}`} title={reviewerWords(r, repo)} detail={[verdictWord(r).text, findingsWord(r), !r.current && "an earlier version"].filter(Boolean).join(", ")} />
              ))}
            </ListSection>
          ) : null}
        </>
      )}
      {/* Always there, read or not: a PR the workspace can't read (it isn't reachable, or no bot lands PRs on its repo) still opens on GitHub. */}
      <ListSection plain>
        <ListRow title={`Open on ${host}`} icon="external" onPress={() => void Linking.openURL(url)} chevron={false} />
      </ListSection>
      {/* Read from the workspace's own record while GitHub doesn't answer: said once, quietly, at the foot. */}
      {got?.githubError === undefined ? null : <Text style={[type.footnote, styles.edge, { color: t.secondary }]}>{got.githubError.replace(/`/gu, "")}</Text>}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  // The rows' sections keep their own edge (List.tsx); the title, the verdict and the lines between them keep the same.
  page: { paddingBottom: space.xxl },
  edge: { marginHorizontal: space.lg, marginTop: space.lg },
  top: { gap: 2, paddingTop: space.sm, paddingHorizontal: space.lg },
  council: { marginHorizontal: space.lg, marginTop: space.xl },
  sent: { marginTop: space.sm },
  tabular: { fontVariant: ["tabular-nums"] },
  skeleton: { gap: space.md },
});
