import { memo, useCallback, useMemo, useState } from "react";
import { Alert, FlatList, ScrollView, StyleSheet, Switch } from "react-native";
import { SIMPLE_DESCRIPTION, type ProjectSummary } from "../desktop";
import { shallowEqual, useHubSelect, useSession, type SettingsProps } from "../hubContext";
import { refOf } from "../projectKey";
import type { Key } from "../store";
import { space, useTheme } from "../theme";
import { ListRow, ListSection, Plain } from "../ui/List";
import { Avatar } from "../ui/Avatar";
import { errorWords } from "./manage/parts";

interface BotEntry {
  readonly key: Key;
  readonly project: ProjectSummary;
}

const sameBotEntries = (a: readonly BotEntry[] | undefined, b: readonly BotEntry[] | undefined): boolean => {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.key !== y.key ||
      x.project.title !== y.project.title ||
      x.project.simpleMode !== y.project.simpleMode ||
      x.project.avatar !== y.project.avatar
    ) {
      return false;
    }
  }
  return true;
};

const BotRow = memo(function BotRow({
  entry,
  bg,
  onOpen,
}: {
  entry: BotEntry;
  bg: string;
  onOpen: (key: Key, title: string) => void;
}) {
  const { key, project } = entry;
  return (
    <ListRow
      title={project.title}
      mark={<Avatar picture={project} name={project.title} size={28} />}
      tint={bg}
      value={project.simpleMode ? "Simple" : undefined}
      onPress={() => onOpen(key, project.title)}
    />
  );
});

const botKey = (entry: BotEntry): string => entry.key;

export function Bots({ navigation }: SettingsProps<"Bots">) {
  const theme = useTheme();
  // Only re-render when a bot's title, avatar, or simpleMode actually changes — never on background message/activity ticks.
  const entries = useHubSelect((s): readonly BotEntry[] => {
    const ps = s.projects;
    if (ps === undefined) return EMPTY_BOTS;
    const out: BotEntry[] = [];
    for (const key in ps) {
      const project = ps[key]!;
      if (project.simpleMode !== undefined) out.push({ key, project });
    }
    out.sort((first, second) => first.project.title.localeCompare(second.project.title));
    return out;
  }, sameBotEntries) ?? EMPTY_BOTS;

  const onOpen = useCallback(
    (key: Key, title: string) => navigation.navigate("Bot", { key, title }),
    [navigation],
  );
  const renderBot = useCallback(
    ({ item }: { item: BotEntry }) => <BotRow entry={item} bg={theme.bg} onOpen={onOpen} />,
    [theme.bg, onOpen],
  );
  const contentStyle = useMemo(() => styles.list, []);

  return (
    <Plain.Provider value={true}>
      <FlatList
        data={entries}
        keyExtractor={botKey}
        renderItem={renderBot}
        contentInsetAdjustmentBehavior="automatic"
        style={{ backgroundColor: theme.bg }}
        contentContainerStyle={contentStyle}
        initialNumToRender={14}
        maxToRenderPerBatch={10}
        windowSize={5}
      />
    </Plain.Provider>
  );
}

const EMPTY_BOTS: readonly BotEntry[] = [];

export function Bot({ route }: SettingsProps<"Bot">) {
  const theme = useTheme();
  const session = useSession();
  const { key } = route.params;
  const slice = useHubSelect(
    (s) => ({
      project: s.projects?.[key],
      live: s.hub.phase === "live",
    }),
    shallowEqual,
  );
  const project = slice?.project;
  const live = slice?.live === true;
  const [saving, setSaving] = useState(false);
  const change = async (simpleMode: boolean) => {
    setSaving(true);
    const result = await session.call("project_settings_set", { ...refOf(key), simpleMode });
    setSaving(false);
    if (!result.ok) Alert.alert("Couldn’t change Simple", errorWords(result.error));
  };
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" style={{ backgroundColor: theme.bg }}>
      <ListSection plain header="Bot profile" footer={project ? SIMPLE_DESCRIPTION : "This bot is no longer available."}>
        <ListRow title="Simple" accessory={
          <Switch accessibilityLabel="Simple" accessibilityHint={SIMPLE_DESCRIPTION} value={project?.simpleMode === true} trackColor={{ true: theme.accentFill }}
            disabled={project?.simpleMode === undefined || saving || !live} onValueChange={(next) => void change(next)} />
        } />
      </ListSection>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  list: { paddingTop: space.lg, paddingBottom: space.xxl },
});
