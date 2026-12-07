// A bot's Computer, pushed from its screen, as the desktop's Computer section: Runs on, headed "Agents run on", where the
// agents its lead starts run, the lead itself staying on the bot's machine (Automatic, or one real machine, provider and
// exact size together, a tap picking it), then for its own directory and each other
// repo, what its setup installs (its commands, read-only here; the desktop edits them), the image its agents' computers
// start from (Ready, Building…, Failed with its log, Not built yet; when it was built and its size) and Rebuild
// (project_image_rebuild). The hub's project.settings brings each change, a build's end too.
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import type { ComputerImage, ProjectSummary } from "../../desktop";
import { useHub, type ChatInfoProps } from "../../hubContext";
import { refOf } from "../../store";
import { mono, shape, space, type, useTheme } from "../../theme";
import * as Clipboard from "expo-clipboard";
import { haptics } from "../../ui/haptics";
import { ListRow, ListSection } from "../../ui/List";
import { PRESSED_OPACITY } from "../../ui/motion";
import { EmptyState } from "../../ui/States";
import { useNow } from "../time";
import { pickComputer, readComputer, rebuildImage } from "./api";
import { canRebuild, commandsOf, imageRows, runsOnRows, setupTargets, touchesComputer, type RunsOnRow, type SetupTarget } from "./computerModel";
import { Icon } from "../../ui/Icon";
import { errorWords, Problem, useRead } from "./parts";

export function Computer({ navigation, route }: ChatInfoProps<"Computer">) {
  const t = useTheme();
  const { state, session } = useHub();
  const key = route.params.key;
  const p = state.projects?.[key];
  // Pulled down, or a project.settings for this bot: every section reads again.
  const [gen, setGen] = useState(0);
  const again = useCallback(() => setGen((g) => g + 1), []);
  const machineId = p?.machineId;
  const projectId = p?.projectId;
  useEffect(() => {
    if (machineId === undefined || projectId === undefined) return;
    return session.onEvent((event) => (touchesComputer(event, { machineId, projectId }) ? again() : undefined));
  }, [session, machineId, projectId, again]);
  if (p === undefined) {
    return (
      <View style={[styles.fill, { backgroundColor: t.grouped }]}>
        {state.projects === undefined ? <ActivityIndicator style={styles.loading} color={t.secondary} /> : <EmptyState icon="folder" title="Not Here" body="The workspace doesn't list it any more." />}
      </View>
    );
  }
  return (
    <ScrollView
      style={{ backgroundColor: t.grouped }}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={again} tintColor={t.secondary} />}
    >
      <RunsOn project={p} gen={gen} />
      {setupTargets(p).map((target) => (
        <Setup key={target.repo ?? ""} project={p} target={target} gen={gen} onLog={(log) => navigation.navigate("ComputerLog", { log })} />
      ))}
    </ScrollView>
  );
}

/**
 * Runs on: Automatic, then each real machine the bot may have, the pick checked. A tap picks one at once; one that
 * can't be used now says why under it and takes no tap. No section when there is nothing to pick.
 */
function RunsOn({ project: p, gen }: { project: ProjectSummary; gen: number }) {
  const t = useTheme();
  const { state, session } = useHub();
  const key = `${p.machineId}/${p.projectId}`;
  const read = useRead(() => readComputer(session, refOf(key)), [session, key, gen]);
  // The pick just made, checked at once until the next read brings the hub's.
  const [mine, setMine] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState<string | undefined>(undefined);
  const settings = read.value?.ok === true ? read.value.value : undefined;
  useEffect(() => setMine(undefined), [settings]);
  const rows = runsOnRows(settings);
  if (rows.length === 0) return null;
  const live = state.hub.phase === "live";
  const checked = (row: RunsOnRow) => (mine === undefined ? row.selected : row.key === mine);
  const choose = (row: RunsOnRow) => {
    if (checked(row) || busy !== undefined) return;
    haptics.tap();
    setBusy(row.key);
    void pickComputer(session, refOf(key), row.pick).then((r) => {
      setBusy(undefined);
      if (!r.ok) {
        haptics.warning();
        return Alert.alert("Couldn't change it", errorWords(r.error));
      }
      haptics.success();
      setMine(row.key);
    });
  };
  return (
    <ListSection header="Agents run on">
      {rows.flatMap((row) => [
        <ListRow
          key={row.key}
          title={row.title}
          {...(row.why !== undefined && checked(row) ? { detail: "Its agents wait until it's available" } : {})}
          chevron={false}
          {...(live && row.why === undefined ? { onPress: () => choose(row) } : {})}
          {...(busy === row.key
            ? { accessory: <ActivityIndicator color={t.secondary} /> }
            : checked(row)
              ? { accessory: <Icon name="done" size={17} color={t.accent} weight="semibold" /> }
              : {})}
        />,
        ...(row.note === undefined ? [] : [<Note key={`${row.key}:note`} why={row.note.why} {...(row.note.fix === undefined ? {} : { fix: row.note.fix })} />]),
      ])}
    </ListSection>
  );
}

/** Why the rows above it can't be picked, said once, and the command that fixes it, copied with a tap. */
function Note({ why, fix }: { why: string; fix?: string }) {
  const t = useTheme();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () => {
    if (fix === undefined) return;
    void Clipboard.setStringAsync(fix);
    haptics.success();
    setCopied(true);
  };
  return (
    <View style={styles.note}>
      <Text style={[type.footnote, { color: t.secondary }]}>{why}</Text>
      {fix === undefined ? null : (
        <Pressable onPress={copy} accessibilityRole="button" accessibilityLabel={`Command: ${fix}`} accessibilityHint="Copies the command">
          {({ pressed }) => (
            <View style={[styles.fix, { backgroundColor: t.fillQuiet }, pressed && { opacity: PRESSED_OPACITY }]}>
              <Text style={[styles.code, styles.fill, { color: t.label }]}>{fix}</Text>
              <Text style={[type.footnote, { color: t.accent }]}>{copied ? "Copied" : "Copy"}</Text>
            </View>
          )}
        </Pressable>
      )}
    </View>
  );
}

/** One repo's setup: its commands, its image's rows, and Rebuild. */
function Setup({ project: p, target, gen, onLog }: { project: ProjectSummary; target: SetupTarget; gen: number; onLog: (log: string) => void }) {
  const t = useTheme();
  const now = useNow();
  const { state, session } = useHub();
  const key = `${p.machineId}/${p.projectId}`;
  const read = useRead(() => readComputer(session, refOf(key), target.repo), [session, key, target.repo, gen]);
  // Rebuild's answer, shown at once until the next read brings the hub's.
  const [answered, setAnswered] = useState<ComputerImage | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const result = read.value;
  const settings = result?.ok === true ? result.value : undefined;
  useEffect(() => setAnswered(undefined), [settings]);
  const commands = commandsOf(settings?.setup);
  const image = answered ?? settings?.image;
  const rows = imageRows(image, commands.length > 0, now);
  const live = state.hub.phase === "live";

  const rebuild = () => {
    haptics.tap();
    setBusy(true);
    void rebuildImage(session, refOf(key), target.repo).then((r) => {
      setBusy(false);
      if (!r.ok) {
        haptics.warning();
        return Alert.alert("Couldn't rebuild", errorWords(r.error));
      }
      haptics.success();
      setAnswered(r.value);
    });
  };

  if (settings === undefined) {
    return (
      <>
        <ListSection header={target.title}>
          <ListRow title={result?.ok === false ? "Couldn't read it" : "Reading…"} {...(result === undefined ? { accessory: <ActivityIndicator color={t.secondary} /> } : {})} />
        </ListSection>
        <Problem text={result?.ok === false ? errorWords(result.error) : undefined} />
      </>
    );
  }
  return (
    <>
      <ListSection header={target.title}>
        {commands.length === 0 ? <ListRow title="No commands" /> : commands.map((c, i) => <Command key={`${String(i)}:${c}`} text={c} />)}
      </ListSection>
      {rows.length === 0 ? null : (
        <ListSection>
          {rows.map((row) => (
            <ListRow
              key={row.title}
              title={row.title}
              value={row.value}
              valueColor={row.tone === "danger" ? t.danger : t.secondary}
              {...(row.tone === "busy" ? { accessory: <ActivityIndicator color={t.secondary} /> } : {})}
              {...(row.log === undefined ? {} : { onPress: () => onLog(row.log ?? "") })}
            />
          ))}
          {live && canRebuild(image, commands.length > 0) ? <Action title="Rebuild" busy={busy} onPress={rebuild} /> : null}
        </ListSection>
      )}
    </>
  );
}

/** A setup command as it runs: monospaced, wrapped, copyable. */
function Command({ text }: { text: string }) {
  const t = useTheme();
  return (
    <View style={styles.command}>
      <Text style={[styles.code, { color: t.label }]} selectable>
        {text}
      </Text>
    </View>
  );
}

/** A row that does one thing, its title in the accent, as iOS Settings' own; a spinner while it does. */
function Action({ title, busy, onPress }: { title: string; busy: boolean; onPress: () => void }) {
  const t = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ busy, disabled: busy }} disabled={busy} onPress={onPress}>
      {({ pressed }) => (
        <View style={[styles.action, pressed && { backgroundColor: t.fillQuiet }]}>
          <Text style={[type.body, styles.fill, { color: t.accent, opacity: busy ? PRESSED_OPACITY : 1 }]}>{title}</Text>
          {busy ? <ActivityIndicator color={t.secondary} /> : null}
        </View>
      )}
    </Pressable>
  );
}

/** A failed build's log: the end of it, as the hub keeps it, copyable. */
export function ComputerLog({ route }: ChatInfoProps<"ComputerLog">) {
  const t = useTheme();
  return (
    <ScrollView style={{ backgroundColor: t.grouped }} contentInsetAdjustmentBehavior="automatic" contentContainerStyle={{ paddingBottom: space.xxl }}>
      <ListSection>
        <View style={styles.log}>
          <Text style={[styles.code, { color: t.label }]} selectable>
            {route.params.log}
          </Text>
        </View>
      </ListSection>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  loading: { marginTop: 64 },
  command: { minHeight: shape.row, justifyContent: "center", paddingHorizontal: space.lg, paddingVertical: 11 },
  code: { fontFamily: mono, fontSize: 13, lineHeight: 18 },
  action: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: shape.row, paddingHorizontal: space.lg, paddingVertical: 11 },
  log: { paddingHorizontal: space.lg, paddingVertical: space.md },
  note: { gap: space.sm, paddingHorizontal: space.lg, paddingVertical: 11 },
  fix: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: 10, borderCurve: "continuous" },
});
