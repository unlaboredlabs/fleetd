// A chat's Artifacts, pushed from its Info: the reports its lead and agents published, the newest first, each a row
// with its title and a line of its format, who, when and its version. Tapping one opens it (Artifact.tsx). Under them,
// the files sent in the chat: tapping one opens it in iOS's own previewer, as its bubble does; holding one opens an
// earlier version of it, or removes it with them. The list reads again on
// artifacts.changed and on a message in the chat, so a new one shows while it is open.
import { useFocusEffect } from "@react-navigation/native";
import { memo, useCallback, useEffect, useMemo, useRef } from "react";
import { ActivityIndicator, Alert, Pressable, RefreshControl, SectionList, StyleSheet, Text, View, type SectionListData, type SectionListRenderItemInfo } from "react-native";
import { listTime, type Clock } from "../../chatView";
import type { ProjectRef } from "../../desktop";
import { glyphOf } from "../../desktop";
import { useHubSelect, useSession, type ChatInfoProps } from "../../hubContext";
import type { Session } from "../../session";
import { shape, space, type, useTheme } from "../../theme";
import { haptics } from "../../ui/haptics";
import { Icon } from "../../ui/Icon";
import { groupRowStyle, listStyles } from "../../ui/List";
import { GLYPHS } from "../../ui/Media";
import { HoldMenu } from "../../ui/HoldMenu";
import type { MenuItem } from "../../ui/Menu";
import { EmptyState } from "../../ui/States";
import { errorWords, Problem, Symbol, useRead } from "../manage/parts";
import { useNow } from "../time";
import { invalidateArtifacts, listArtifacts, peekArtifacts, removeChatFile, touchesArtifacts } from "./api";
import { useOpenFile } from "./useOpenFile";
import { earlierOf, fileLine, rowLine, type ArtifactFormat, type ChatFile } from "./model";

type ArtifactEntry = { readonly kind: "artifact"; readonly name: string; readonly title: string; readonly format: ArtifactFormat; readonly meta: Parameters<typeof rowLine>[0]; readonly at: string };
type FileEntry = { readonly kind: "file"; readonly file: ChatFile };
type RowEntry = ArtifactEntry | FileEntry;
interface ArtifactSection {
  readonly key: string;
  readonly header?: string | undefined;
  readonly footer?: string | undefined;
  readonly data: readonly RowEntry[];
}

export function Artifacts({ navigation, route }: ChatInfoProps<"Artifacts">) {
  const t = useTheme();
  const now = useNow();
  const session = useSession();
  const key = route.params.key;
  const p = useHubSelect((s) => s.projects?.[key]);
  const list = useRead(
    () => (p === undefined ? Promise.resolve(undefined) : listArtifacts(session, p)),
    [session, p?.machineId, p?.projectId],
    () => (p === undefined ? undefined : peekArtifacts(session, p)),
  );
  useArtifactsChanged(session, p, list.reload);
  const refresh = useCallback(() => {
    if (p !== undefined) invalidateArtifacts(session, p);
    list.reload();
  }, [session, p, list.reload]);
  const r = list.value;

  const openArtifact = useCallback(
    (name: string) => {
      haptics.tap();
      navigation.navigate("Artifact", { key, name });
    },
    [navigation, key],
  );

  // Whether the hub keeps a file's versions and lets a person remove one.
  const keeps = useHubSelect((s) => s.hub.phase === "live" && s.hub.features?.includes("file_versions") === true) === true;
  const removeFile = useCallback(
    (file: ChatFile) => {
      if (p === undefined) return;
      const gone = (file.versions?.length ?? 1) > 1 ? "It goes with its earlier versions" : "It goes";
      Alert.alert(`Remove ${file.name}?`, `${gone}, for everyone in this bot, and can't be brought back. A copy someone saved stays theirs.`, [
        { text: "Keep It", style: "cancel" },
        {
          text: "Remove",
          style: "destructive",
          onPress: () =>
            void removeChatFile(session, p, file.attachmentId).then((done) => {
              if (!done.ok) {
                haptics.warning();
                return Alert.alert(`Couldn't remove ${file.name}`, errorWords(done.error));
              }
              haptics.success();
              refresh();
            }),
        },
      ]);
    },
    [session, p, refresh],
  );

  const listSections = useMemo<readonly ArtifactSection[]>(() => {
    if (r?.ok !== true) return [];
    const out: ArtifactSection[] = [];
    if (r.value.artifacts.length > 0) {
      out.push({
        key: "artifacts",
        footer: "Every version is kept: open one to see the older ones.",
        data: r.value.artifacts.map((a) => ({ kind: "artifact", name: a.name, title: a.newest.title, format: a.newest.format, meta: a.newest, at: a.newest.at })),
      });
    }
    if (r.value.files.length > 0) {
      out.push({
        key: "files",
        header: "Files",
        footer: keeps ? "Hold a file for its earlier versions, or to remove it." : undefined,
        data: r.value.files.map((f) => ({ kind: "file", file: f })),
      });
    }
    return out;
  }, [r, keeps]);

  const renderSectionHeader = useCallback(
    ({ section }: { section: SectionListData<RowEntry, ArtifactSection> }) =>
      section.header === undefined ? (
        <View style={listStyles.sectionSpacer} />
      ) : (
        <Text style={[type.headline, listStyles.sectionHeader, { color: t.label }]} accessibilityRole="header">
          {section.header}
        </Text>
      ),
    [t.label],
  );

  const renderSectionFooter = useCallback(
    ({ section }: { section: SectionListData<RowEntry, ArtifactSection> }) =>
      section.footer === undefined ? null : <Text style={[type.footnote, listStyles.sectionFooter, { color: t.secondary }]}>{section.footer}</Text>,
    [t.secondary],
  );

  const renderItem = useCallback(
    ({ item, index, section }: SectionListRenderItemInfo<RowEntry, ArtifactSection>) => (
      <View style={groupRowStyle(index, section.data.length, t.cell)}>
        {item.kind === "artifact" ? (
          <ArtifactRow name={item.name} title={item.title} format={item.format} line={rowLine(item.meta, listTime(item.at, now))} onOpen={openArtifact} />
        ) : (
          <FileRow chatKey={key} file={item.file} now={now} onRemove={keeps ? removeFile : undefined} />
        )}
      </View>
    ),
    [t.cell, now, openArtifact, key, keeps, removeFile],
  );

  if (p === undefined) return <EmptyState icon="folder" title="Not Here" body="The workspace doesn't list it any more." />;
  return (
    <SectionList<RowEntry, ArtifactSection>
      style={{ backgroundColor: t.grouped }}
      sections={listSections}
      keyExtractor={entryKey}
      stickySectionHeadersEnabled={false}
      initialNumToRender={16}
      maxToRenderPerBatch={10}
      windowSize={5}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={refresh} tintColor={t.secondary} />}
      ListHeaderComponent={
        r === undefined ? (
          <ActivityIndicator style={styles.loading} color={t.secondary} />
        ) : !r.ok ? (
          <Problem text={`Couldn't read the artifacts: ${errorWords(r.error)}`} />
        ) : r.value.artifacts.length === 0 && r.value.files.length === 0 ? (
          <EmptyState icon="folder" title="No Artifacts Yet" body="When the lead or an agent writes a report too long for the chat, it publishes it here, and the chat shows a card for it. Every version is kept. Files sent in the chat show here too." />
        ) : undefined
      }
      renderSectionHeader={renderSectionHeader}
      renderSectionFooter={renderSectionFooter}
      renderItem={renderItem}
    />
  );
}

const entryKey = (item: RowEntry): string => (item.kind === "artifact" ? `a:${item.name}` : `f:${item.file.attachmentId}`);

const ArtifactRow = memo(function ArtifactRow({ name, title, format, line, onOpen }: { name: string; title: string; format: ArtifactFormat; line: string; onOpen: (name: string) => void }) {
  const t = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${title}, ${line}`} onPress={() => onOpen(name)}>
      {({ pressed }) => (
        <View style={[styles.row, pressed && { backgroundColor: t.fillQuiet }]}>
          <ArtifactTile format={format} />
          <View style={styles.grow}>
            <Text style={[type.body, { color: t.label }]} numberOfLines={1}>
              {title}
            </Text>
            <Text style={[type.footnote, styles.meta, { color: t.secondary }]} numberOfLines={1}>
              {line}
            </Text>
          </View>
          <Icon name="chevron" size={14} color={t.tertiary} weight="semibold" />
        </View>
      )}
    </Pressable>
  );
});

/** A file sent in the chat: its kind's tile, its name and a line of its version, kind, size and when. A tap reads it
 * from the hub and shows it, or says why it couldn't; its hold menu opens an earlier version, or removes it. */
const FileRow = memo(function FileRow({ chatKey, file, now, onRemove }: { chatKey: string; file: ChatFile; now: Clock; onRemove: ((file: ChatFile) => void) | undefined }) {
  const t = useTheme();
  const { busy, open } = useOpenFile(chatKey);
  const glyph = GLYPHS[glyphOf(file.mime)];
  const line = fileLine(file, listTime(file.at, now));
  const items: MenuItem[] = [
    ...earlierOf(file).map((v): MenuItem => ({ label: `Version ${String(v.version)}, ${listTime(v.at, now)}`, icon: "file", presents: true, onPress: () => open({ attachmentId: v.attachmentId, name: v.name }) })),
    ...(onRemove === undefined ? [] : [{ label: "Remove…", icon: "trash", destructive: true, presents: true, onPress: () => onRemove(file) } satisfies MenuItem]),
  ];
  return (
    <HoldMenu
      items={items}
      radius={shape.highlight}
      color={t.cell}
      accessibilityRole="button"
      accessibilityLabel={`${file.name}, ${line}`}
      accessibilityHint="Opens it"
      accessibilityState={{ busy }}
      onPress={() => {
        if (!busy) open(file);
      }}
      style={({ pressed }) => (pressed ? { backgroundColor: t.fillQuiet } : undefined)}
    >
      {/* Its own row: the hold lifts a copy of what is in here. */}
      <View style={styles.row}>
        <View style={[styles.tile, styles.fileTile, { backgroundColor: glyph.tint(t) }]}>
          <Icon name={glyph.icon} size={17} color="#FFFFFF" />
        </View>
        <View style={styles.grow}>
          <Text style={[type.body, { color: t.label }]} numberOfLines={1} ellipsizeMode="middle">
            {file.name}
          </Text>
          <Text style={[type.footnote, styles.meta, { color: t.secondary }]} numberOfLines={1}>
            {line}
          </Text>
        </View>
        {busy ? <ActivityIndicator size="small" color={t.secondary} /> : <Icon name="share" size={16} color={t.accent} weight="medium" />}
      </View>
    </HoldMenu>
  );
});

/** Reads again on an artifacts.changed for this chat, and on coming back to the screen (the first focus is the mount's read). */
export const useArtifactsChanged = (session: Session, p: ProjectRef | undefined, reload: () => void): void => {
  const machineId = p?.machineId;
  const projectId = p?.projectId;
  useEffect(() => {
    if (machineId === undefined || projectId === undefined) return;
    const ref = { machineId, projectId };
    return session.onEvent((event) => {
      if (touchesArtifacts(event, ref)) {
        invalidateArtifacts(session, ref);
        reload();
      }
    });
  }, [session, machineId, projectId, reload]);
  const shown = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (shown.current) reload();
      shown.current = true;
    }, [reload]),
  );
};

/** A format's tile, a list row's soft neutral one: a page of text for Markdown, a chart page for HTML. */
export function ArtifactTile({ format, size = 29 }: { format: ArtifactFormat; size?: number }) {
  const t = useTheme();
  const glyph = size * 0.58;
  return (
    <View style={[styles.tile, { width: size, height: size, borderRadius: size * 0.24, backgroundColor: t.fillQuiet }]}>
      {format === "html" ? (
        <Symbol ios="chart.bar.doc.horizontal.fill" android="insert_chart" size={glyph} color={t.label} weight="medium" />
      ) : (
        <Symbol ios="doc.text.fill" android="description" size={glyph} color={t.label} weight="medium" />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  loading: { marginTop: 64 },
  row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: shape.row, paddingHorizontal: space.lg, paddingVertical: 10 },
  tile: { alignItems: "center", justifyContent: "center" },
  fileTile: { width: 29, height: 29, borderRadius: shape.tile },
  grow: { flex: 1, gap: 1 },
  meta: { marginTop: 2 },
});
