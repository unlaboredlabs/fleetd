// One version of a skill, pushed from its history: its why, who wrote it and when, and what it changed from the
// version before as a prose diff (lines added in green, removed in red, the words that changed inside a line marked,
// unchanged runs folded to a row that opens them). An older version of the project's own skill can be restored: it comes
// back as a new version (skill_revert), so nothing is lost.
import { memo, useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Pressable, ScrollView, StyleSheet, Text, View, type ListRenderItemInfo } from "react-native";
import { fullTime } from "../../chatView";
import { diffChunks, type DiffChunk, type DiffLine, type DiffPiece } from "../../desktop";
import { shallowEqual, useHubSelect, useSession, type ChatInfoProps } from "../../hubContext";
import { mono, type Palette, shape, space, type, useTheme } from "../../theme";
import { Button } from "../../ui/Button";
import { haptics } from "../../ui/haptics";
import { groupRowStyle } from "../../ui/List";
import { EmptyState } from "../../ui/States";
import { useNow } from "../time";
import { errorWords, Note, Problem, useRead } from "./parts";
import { peekSkillVersionPair, readSkillVersionPair, restoreSkill } from "./skillsApi";
import { diffSummary, offers, whoOf } from "./skillsModel";

export function SkillVersion({ navigation, route }: ChatInfoProps<"SkillVersion">) {
  const t = useTheme();
  const now = useNow();
  const session = useSession();
  const { key, origin, name, version } = route.params;
  const slice = useHubSelect((s) => ({ p: s.projects?.[key], meName: s.meName, live: s.hub.phase === "live" }), shallowEqual);
  const p = slice?.p;
  const meName = slice?.meName;
  const live = slice?.live ?? false;
  const read = useRead(
    () => (p === undefined ? Promise.resolve(undefined) : readSkillVersionPair(session, p, origin, name, version)),
    [session, p?.machineId, p?.projectId, origin, name, version],
    () => (p === undefined ? undefined : peekSkillVersionPair(session, p, origin, name, version)),
  );
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const r = read.value;
  const pair = r?.ok === true ? r.value : undefined;
  const after = pair?.after;
  const before = pair?.before;

  const chunks = useMemo(() => (after === undefined ? [] : diffChunks(before ?? "", after.text, open, DIFF_CONTEXT)), [before, after?.text, open]);
  const summary = useMemo(() => (after === undefined ? "" : before === undefined ? "Its first version" : diffSummary(before, after.text)), [before, after?.text]);
  const c = useMemo(() => tones(t), [t.dark]);

  const unfold = useCallback((from: number) => {
    haptics.tap();
    setOpen((prev) => {
      const next = new Set(prev);
      next.add(from);
      return next;
    });
  }, []);

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<DiffChunk>) => (
      <View
        style={[
          groupRowStyle(index, chunks.length, t.cell),
          index === 0 ? styles.firstChunk : null,
          index === chunks.length - 1 ? styles.lastChunk : null,
        ]}
      >
        {item.t === "fold" ? (
          <FoldRow from={item.from} count={item.count} onOpen={unfold} />
        ) : (
          <Line line={item.line} tones={c} />
        )}
      </View>
    ),
    [chunks.length, t.cell, unfold, c],
  );

  if (p === undefined) return <EmptyState icon="folder" title="Not Here" body="The workspace doesn't list it any more." />;
  if (r === undefined) return <ActivityIndicator style={styles.loading} color={t.secondary} />;
  if (!r.ok || after === undefined) {
    return (
      <ScrollView style={{ backgroundColor: t.grouped }} contentInsetAdjustmentBehavior="automatic">
        <Problem text={`Couldn't read this version: ${r.ok ? "Missing version" : errorWords(r.error)}`} />
      </ScrollView>
    );
  }
  const v = after.versions.find((x) => x.version === version);
  const current = after.versions[0]?.version === version;
  const restorable = !current && offers(after.skill).edit && live;
  const who = v === undefined ? undefined : whoOf(v, meName);

  const restore = () => {
    setBusy(true);
    void restoreSkill(session, p, name, version).then((res) => {
      setBusy(false);
      if (!res.ok) return Alert.alert("Couldn't restore it", errorWords(res.error));
      haptics.success();
      navigation.popTo("Skill", { key, origin, name });
    });
  };

  return (
    <FlatList<DiffChunk>
      style={{ backgroundColor: t.grouped }}
      data={chunks}
      keyExtractor={chunkKey}
      initialNumToRender={30}
      maxToRenderPerBatch={20}
      windowSize={7}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      ListHeaderComponent={
        <>
          <View style={styles.head}>
            {v?.why === undefined ? null : (
              <Text style={[type.title3, { color: t.label }]} selectable>
                {v.why}
              </Text>
            )}
            {v === undefined || who === undefined ? null : (
              <Text style={[type.subhead, { color: t.secondary }]}>
                {who === "you" ? "You" : who}, {fullTime(v.at, now)}
              </Text>
            )}
            {current ? (
              <View style={[styles.pill, { backgroundColor: t.accentSoft }]}>
                <Text style={[type.footnote, styles.pillText, { color: t.accent }]}>Current version</Text>
              </View>
            ) : null}
          </View>
          <Text style={[type.footnote, styles.summary, { color: t.secondary }]}>{summary}</Text>
        </>
      }
      ListFooterComponent={
        restorable ? (
          <>
            <View style={styles.actions}>
              <Button label="Restore This Version" kind="tinted" size="large" icon="update" busy={busy} disabled={busy} onPress={restore} />
            </View>
            <Note>It comes back as a new version. The versions after it stay in the history.</Note>
          </>
        ) : undefined
      }
      renderItem={renderItem}
    />
  );
}

/** Unchanged lines kept around a change; a longer unchanged run folds to one row that opens it. */
const DIFF_CONTEXT = 2;

const chunkKey = (c: DiffChunk): string => (c.t === "fold" ? `fold${String(c.from)}` : String(c.ix));

const FoldRow = memo(function FoldRow({ from, count, onOpen }: { from: number; count: number; onOpen: (from: number) => void }) {
  const t = useTheme();
  return (
    <Pressable accessibilityRole="button" onPress={() => onOpen(from)}>
      {({ pressed }) => (
        <View style={[styles.fold, { backgroundColor: pressed ? t.fill : t.fillQuiet }]}>
          <Text style={[type.footnote, { color: t.accent }]}>{count === 1 ? "1 unchanged line" : `${String(count)} unchanged lines`}</Text>
        </View>
      )}
    </Pressable>
  );
});

type DiffTones = ReturnType<typeof tones>;

/** Its colors for an added and a removed line, and stronger ones for the words that changed inside it. */
const tones = (t: Palette) =>
  t.dark
    ? { add: "rgba(48,209,88,0.16)", addWord: "rgba(48,209,88,0.38)", del: "rgba(255,69,58,0.16)", delWord: "rgba(255,69,58,0.38)" }
    : { add: "rgba(52,199,89,0.13)", addWord: "rgba(52,199,89,0.34)", del: "rgba(255,59,48,0.09)", delWord: "rgba(255,59,48,0.24)" };

const Line = memo(function Line({ line, tones: c }: { line: DiffLine; tones: DiffTones }) {
  const t = useTheme();
  const add = line.op === "add";
  const del = line.op === "del";
  const words = line.words;
  return (
    <View style={[styles.line, add && { backgroundColor: c.add }, del && { backgroundColor: c.del }]} accessibilityLabel={`${add ? "Added" : del ? "Removed" : "Unchanged"}: ${line.text}`}>
      <Text style={[styles.gutter, { color: add ? t.success : del ? t.danger : "transparent" }]}>{add ? "+" : del ? "−" : " "}</Text>
      <Text style={[type.subhead, styles.text, { color: line.op === "same" ? t.secondary : t.label }]} selectable>
        {line.text === "" ? " " : words === undefined ? line.text : words.map((w: DiffPiece, i) => <Text key={i} style={w.op === "same" ? null : { backgroundColor: add ? c.addWord : c.delWord }}>{w.text}</Text>)}
      </Text>
    </View>
  );
});

const styles = StyleSheet.create({
  loading: { marginTop: 64 },
  head: { paddingHorizontal: space.lg * 2, paddingTop: space.lg, gap: space.xs },
  pill: { alignSelf: "flex-start", marginTop: space.sm, paddingHorizontal: 10, paddingVertical: 3, borderRadius: shape.pill },
  pillText: { fontWeight: "600" },
  summary: { marginHorizontal: space.lg * 2, marginTop: space.xl, paddingBottom: 7 },
  firstChunk: { paddingTop: space.sm },
  lastChunk: { paddingBottom: space.sm },
  line: { flexDirection: "row", paddingRight: space.lg, paddingVertical: 2 },
  gutter: { width: 28, textAlign: "center", fontFamily: mono, fontSize: 14, lineHeight: 20 },
  text: { flex: 1 },
  fold: { marginHorizontal: space.sm, marginVertical: space.xs, borderRadius: shape.field, borderCurve: "continuous", alignItems: "center", paddingVertical: 7 },
  actions: { marginHorizontal: space.lg, marginTop: space.xl },
});
