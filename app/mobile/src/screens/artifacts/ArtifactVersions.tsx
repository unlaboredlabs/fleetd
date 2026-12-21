// An artifact's versions, pushed from its bar on Android (iOS's bar has a native menu): every version the hub keeps,
// newest first, with who published it and when. Tapping one shows it over the artifact it came from.
import { memo, useCallback } from "react";
import { ActivityIndicator, FlatList, RefreshControl, StyleSheet, Text, View, type ListRenderItemInfo } from "react-native";
import { listTime } from "../../chatView";
import { useHubSelect, useSession, type ChatInfoProps } from "../../hubContext";
import { space, type, useTheme } from "../../theme";
import { haptics } from "../../ui/haptics";
import { Icon } from "../../ui/Icon";
import { groupRowStyle, ListRow, listStyles } from "../../ui/List";
import { EmptyState } from "../../ui/States";
import { errorWords, Problem, useRead } from "../manage/parts";
import { useNow } from "../time";
import { invalidateArtifacts, peekArtifact, readArtifact } from "./api";
import { useArtifactsChanged } from "./Artifacts";
import type { ArtifactVersion } from "./model";

export function ArtifactVersions({ navigation, route }: ChatInfoProps<"ArtifactVersions">) {
  const t = useTheme();
  const now = useNow();
  const session = useSession();
  const { key, name, shown } = route.params;
  const p = useHubSelect((s) => s.projects?.[key]);
  const read = useRead(
    () => (p === undefined ? Promise.resolve(undefined) : readArtifact(session, p, name)),
    [session, p?.machineId, p?.projectId, name],
    () => (p === undefined ? undefined : peekArtifact(session, p, name)),
  );
  useArtifactsChanged(session, p, read.reload);
  const refresh = useCallback(() => {
    if (p !== undefined) invalidateArtifacts(session, p);
    read.reload();
  }, [session, p, read.reload]);

  const r = read.value;
  const versions = r?.ok === true ? r.value.versions : [];
  const newest = versions[0]?.version;
  const active = shown ?? newest;

  const pick = useCallback(
    (version: number) => {
      haptics.tap();
      navigation.popTo("Artifact", { key, name, version: version === newest ? undefined : version });
    },
    [navigation, key, name, newest],
  );

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<ArtifactVersion>) => (
      <View style={groupRowStyle(index, versions.length, t.cell)}>
        <ArtifactVersionRow version={item} detail={`${item.by}, ${listTime(item.at, now)}`} selected={item.version === active} onPick={pick} />
      </View>
    ),
    [versions.length, t.cell, now, active, pick],
  );

  if (p === undefined) return <EmptyState icon="folder" title="Not Here" body="The workspace doesn't list it any more." />;
  if (r === undefined) return <ActivityIndicator style={styles.loading} color={t.secondary} />;
  return (
    <FlatList<ArtifactVersion>
      style={{ backgroundColor: t.grouped }}
      data={r.ok ? versions : []}
      keyExtractor={versionKey}
      initialNumToRender={16}
      maxToRenderPerBatch={12}
      windowSize={5}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={refresh} tintColor={t.secondary} />}
      ListHeaderComponent={
        !r.ok ? (
          <Problem text={`Couldn't read its versions: ${errorWords(r.error)}`} />
        ) : (
          <View style={listStyles.sectionSpacer} />
        )
      }
      ListFooterComponent={
        r.ok && versions.length > 0 ? <Text style={[type.footnote, listStyles.sectionFooter, { color: t.secondary }]}>Every version is kept.</Text> : undefined
      }
      renderItem={renderItem}
    />
  );
}

const versionKey = (v: ArtifactVersion): string => String(v.version);

const ArtifactVersionRow = memo(function ArtifactVersionRow({
  version: v,
  detail,
  selected,
  onPick,
}: {
  version: ArtifactVersion;
  detail: string;
  selected: boolean;
  onPick: (version: number) => void;
}) {
  const t = useTheme();
  return (
    <ListRow
      title={`Version ${String(v.version)}`}
      detail={detail}
      chevron={false}
      {...(selected ? { accessory: <Icon name="check" size={20} color={t.accent} /> } : {})}
      onPress={() => onPick(v.version)}
    />
  );
});

const styles = StyleSheet.create({
  loading: { marginTop: 64 },
});
