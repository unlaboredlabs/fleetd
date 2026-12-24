// A skill's history, pushed from its view: every version the hub keeps, newest first, each with its why, who wrote it
// (its lead, or a person) and when. Tapping one opens what it changed (SkillVersion.tsx).
import { memo, useCallback } from "react";
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View, type ListRenderItemInfo } from "react-native";
import { shallowEqual, useHubSelect, useSession, type ChatInfoProps } from "../../hubContext";
import { shape, space, type, useTheme } from "../../theme";
import { haptics } from "../../ui/haptics";
import { Icon } from "../../ui/Icon";
import { EmptyState } from "../../ui/States";
import { useNow } from "../time";
import { errorWords, Problem, Symbol, useRead } from "./parts";
import { useSkillsChanged } from "./Skills";
import { invalidateSkills, peekSkill, readSkill } from "./skillsApi";
import { versionLine, type SkillVersion } from "./skillsModel";

export function SkillHistory({ navigation, route }: ChatInfoProps<"SkillHistory">) {
  const t = useTheme();
  const now = useNow();
  const session = useSession();
  const { key, origin, name } = route.params;
  const slice = useHubSelect((s) => ({ p: s.projects?.[key], meName: s.meName }), shallowEqual);
  const p = slice?.p;
  const meName = slice?.meName;
  const read = useRead(
    () => (p === undefined ? Promise.resolve(undefined) : readSkill(session, p, origin, name)),
    [session, p?.machineId, p?.projectId, origin, name],
    () => (p === undefined ? undefined : peekSkill(session, p, origin, name)),
  );
  useSkillsChanged(session, p, read.reload);
  const refresh = useCallback(() => {
    if (p !== undefined) invalidateSkills(session, p);
    read.reload();
  }, [session, p, read.reload]);

  const openVersion = useCallback(
    (version: number) => {
      haptics.tap();
      navigation.navigate("SkillVersion", { key, origin, name, version });
    },
    [navigation, key, origin, name],
  );

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<SkillVersion>) => (
      <VersionRow v={item} current={index === 0} line={versionLine(item, now, meName)} onOpen={openVersion} />
    ),
    [now, meName, openVersion],
  );

  const r = read.value;
  if (p === undefined) return <EmptyState icon="folder" title="Not Here" body="The workspace doesn't list it any more." />;
  if (r === undefined) return <ActivityIndicator style={styles.loading} color={t.secondary} />;
  const versions = r.ok ? r.value.versions : [];
  return (
    <FlatList<SkillVersion>
      style={{ backgroundColor: t.grouped }}
      data={r.ok ? versions : []}
      keyExtractor={versionKey}
      initialNumToRender={16}
      maxToRenderPerBatch={12}
      windowSize={5}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.list}
      refreshControl={<RefreshControl refreshing={false} onRefresh={refresh} tintColor={t.secondary} />}
      ListHeaderComponent={!r.ok ? <Problem text={`Couldn't read its history: ${errorWords(r.error)}`} /> : undefined}
      renderItem={renderItem}
    />
  );
}

const versionKey = (v: SkillVersion): string => String(v.version);

const VersionRow = memo(function VersionRow({
  v,
  current,
  line,
  onOpen,
}: {
  v: SkillVersion;
  current: boolean;
  line: { title: string; detail: string };
  onOpen: (version: number) => void;
}) {
  const t = useTheme();
  const agent = v.author === "agent";
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Version ${String(v.version)}${current ? ", current" : ""}: ${line.title}. ${line.detail}`} onPress={() => onOpen(v.version)}>
      {({ pressed }) => (
        <View style={[styles.row, pressed && { backgroundColor: t.fillQuiet }]}>
          <View style={[styles.mark, { backgroundColor: agent ? t.accentSoft : t.fillQuiet }]}>
            {agent ? <Icon name="sparkles" size={15} color={t.accent} weight="medium" /> : <Symbol ios="person.fill" android="person" size={15} color={t.secondary} weight="medium" />}
          </View>
          <View style={styles.grow}>
            <Text style={[type.body, { color: t.label }]} numberOfLines={2}>
              {line.title}
            </Text>
            <Text style={[type.footnote, { color: t.secondary }]} numberOfLines={1}>
              {line.detail}
            </Text>
          </View>
          <Text style={[type.footnote, styles.number, { color: current ? t.accent : t.tertiary }]}>{current ? "Current" : `v${String(v.version)}`}</Text>
          <Icon name="chevron" size={14} color={t.tertiary} weight="semibold" />
        </View>
      )}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  loading: { marginTop: 64 },
  list: { paddingHorizontal: space.lg, paddingTop: space.xl, paddingBottom: space.xxl },
  row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: shape.row, paddingHorizontal: space.lg, paddingVertical: 10 },
  mark: { width: 29, height: 29, borderRadius: 29 / 2, alignItems: "center", justifyContent: "center" },
  grow: { flex: 1, gap: 1 },
  number: { fontVariant: ["tabular-nums"] },
});
