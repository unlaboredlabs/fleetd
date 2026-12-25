// One artifact, pushed from the chat's Artifacts, its card or a link in a message: its newest version, or the one they
// named. Markdown reads as the chat's own formatted text, raw HTML dropped; an HTML page runs in its fenced WebView
// (ArtifactFrame), its scripts off on Android. A link to another of the chat's artifacts opens that
// one. With more than one version, the bar's Versions picks one (a menu on iOS, a pushed list on Android:
// ArtifactVersions), and an older one says so over the page with the way back to the newest.
import { useCallback, useLayoutEffect } from "react";
import { ActivityIndicator, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View, Alert } from "react-native";
import { listTime } from "../../chatView";
import { sharePage } from "../../shareFile";
import { useHubSelect, useSession, type ChatInfoProps } from "../../hubContext";
import { space, type, useTheme } from "../../theme";
import { Button } from "../../ui/Button";
import { haptics } from "../../ui/haptics";
import { ArtifactLinks, Markdown, ReportBlocks } from "../../ui/Markdown";
import { ReportBlock } from "../../ui/report/ReportBlock";
import { EmptyState } from "../../ui/States";
import { errorWords, Problem, Symbol, useRead } from "../manage/parts";
import { useNow } from "../time";
import { invalidateArtifacts, peekArtifact, readArtifact } from "./api";
import { ArtifactFrame } from "./ArtifactFrame";
import { useArtifactsChanged } from "./Artifacts";
import { hasScripts, linkTarget, reportFile, rowLine, type ArtifactVersion } from "./model";

export function Artifact({ navigation, route }: ChatInfoProps<"Artifact">) {
  const t = useTheme();
  const now = useNow();
  const session = useSession();
  const { key, name, version } = route.params;
  const projects = useHubSelect((s) => s.projects);
  const p = projects?.[key];
  const read = useRead(
    () => (p === undefined ? Promise.resolve(undefined) : readArtifact(session, p, name, version)),
    [session, p?.machineId, p?.projectId, name, version],
    () => (p === undefined ? undefined : peekArtifact(session, p, name, version)),
  );
  useArtifactsChanged(session, p, read.reload);
  const refresh = useCallback(() => {
    if (p !== undefined) invalidateArtifacts(session, p);
    read.reload();
  }, [session, p, read.reload]);
  const r = read.value;
  const v = r?.ok === true ? r.value : undefined;
  const versions = v?.versions ?? [];
  const shown = v?.artifact.version;

  // The report itself, as a file named by its title: whoever gets it needs no fleetd.
  const share = useCallback(() => {
    if (v === undefined) return;
    haptics.tap();
    sharePage(reportFile(v.artifact, v.content)).catch((e: unknown) => Alert.alert(Platform.OS === "ios" ? "The report wasn't shared" : "The report wasn't saved", e instanceof Error ? e.message : undefined));
  }, [v]);

  useLayoutEffect(() => {
    const pick = (n: number) => {
      haptics.tap();
      navigation.setParams({ version: n === versions[0]?.version ? undefined : n });
    };
    const label = (x: ArtifactVersion) => `Version ${String(x.version)}`;
    const detail = (x: ArtifactVersion) => `${x.by}, ${listTime(x.at, now)}`;
    navigation.setOptions({
      title: v?.artifact.title ?? "",
      ...(Platform.OS === "ios"
        ? {
            unstable_headerRightItems: () => [
              ...(shown === undefined ? [] : [{ type: "button" as const, label: "Share", icon: { type: "sfSymbol" as const, name: "square.and.arrow.up" as const }, accessibilityLabel: "Share", onPress: share }]),
              ...(versions.length > 1
                ? [
                    {
                      type: "menu" as const,
                      label: "Versions",
                      icon: { type: "sfSymbol" as const, name: "clock.arrow.circlepath" as const },
                      accessibilityLabel: "Versions",
                      menu: {
                        title: "Versions",
                        items: versions.map((x) => ({ type: "action" as const, label: label(x), subtitle: detail(x), state: x.version === shown ? ("on" as const) : ("off" as const), onPress: () => pick(x.version) })),
                      },
                    },
                  ]
                : []),
            ],
          }
        : {
            headerRight: () => (
              <View style={styles.headerItems}>
                {versions.length > 1 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Versions"
                    hitSlop={12}
                    onPress={() => {
                      haptics.tap();
                      navigation.navigate("ArtifactVersions", { key, name, shown });
                    }}
                  >
                    <Symbol ios="clock.arrow.circlepath" android="history" size={22} color={t.accent} />
                  </Pressable>
                ) : null}
                {shown === undefined ? null : (
                  <Pressable accessibilityRole="button" accessibilityLabel="Save a copy" hitSlop={12} onPress={share}>
                    <Symbol ios="square.and.arrow.down" android="download" size={22} color={t.accent} />
                  </Pressable>
                )}
              </View>
            ),
          }),
    });
  }, [navigation, t, v?.artifact.title, versions, shown, now, key, name, share]);

  // A link in a report to another of the chat's artifacts, or another bot's, opens it over this one.
  const openLink = useCallback(
    (url: string) => {
      const to = linkTarget(url, key, projects);
      if (to !== undefined) {
        haptics.tap();
        navigation.push("Artifact", { key: to.key, name: to.name, version: to.version });
      }
      return to !== undefined;
    },
    [navigation, key, projects],
  );

  if (p === undefined) return <EmptyState icon="folder" title="Not Here" body="The workspace doesn't list it any more." />;
  if (r === undefined) return <ActivityIndicator style={styles.loading} color={t.secondary} />;
  if (!r.ok) {
    if (r.error.code === "not_found") return <EmptyState icon="folder" title="Not Here" body="This chat doesn't have that artifact." />;
    return (
      <ScrollView style={{ backgroundColor: t.grouped }} contentInsetAdjustmentBehavior="automatic">
        <Problem text={`Couldn't read it: ${errorWords(r.error)}`} />
      </ScrollView>
    );
  }
  const a = r.value.artifact;
  const newest = versions[0]?.version ?? a.version;
  const older =
    a.version === newest ? null : (
      <View style={[styles.older, { backgroundColor: t.surface }]}>
        <Text style={[type.footnote, styles.grow, { color: t.secondary }]}>{`Version ${String(a.version)} of ${String(newest)}`}</Text>
        <Button label="Show Newest" kind="plain" onPress={() => navigation.setParams({ version: undefined })} />
      </View>
    );
  if (a.format === "html") {
    return (
      <View style={[styles.grow, { backgroundColor: t.bg }]}>
        {older}
        {/* Android shows the page with its scripts off (model.ts stillPage). */}
        {Platform.OS === "android" && hasScripts(r.value.content) ? (
          <Text style={[type.footnote, styles.still, { color: t.secondary, backgroundColor: t.surface }]}>Its buttons and moving parts work on iPhone and on a computer.</Text>
        ) : null}
        <ArtifactFrame key={`${name}@${String(a.version)}`} html={r.value.content} title={a.title} />
      </View>
    );
  }
  return (
    <ScrollView
      style={{ backgroundColor: t.bg }}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.doc}
      refreshControl={<RefreshControl refreshing={false} onRefresh={refresh} tintColor={t.secondary} />}
    >
      {older}
      <Text style={[type.footnote, { color: t.secondary }]}>{rowLine(a, listTime(a.at, now))}</Text>
      <ArtifactLinks.Provider value={openLink}>
        <ReportBlocks.Provider value={ReportBlock}>
          <Markdown text={r.value.content} ink={t.label} holdsBlocks={false} ground={t.bg} />
        </ReportBlocks.Provider>
      </ArtifactLinks.Provider>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  loading: { marginTop: 64 },
  grow: { flex: 1 },
  doc: { padding: space.lg, gap: space.md, paddingBottom: space.xxl },
  still: { paddingHorizontal: space.lg, paddingVertical: space.sm },
  headerItems: { flexDirection: "row", alignItems: "center", gap: space.xl },
  older: { flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.lg, paddingRight: space.sm, minHeight: 44 },
});
