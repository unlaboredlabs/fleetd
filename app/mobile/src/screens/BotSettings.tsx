import { useState } from "react";
import { Alert, ScrollView, Switch } from "react-native";
import { SIMPLE_DESCRIPTION } from "../desktop";
import { useHub, type SettingsProps } from "../hubContext";
import { refOf } from "../projectKey";
import { useTheme } from "../theme";
import { ListRow, ListSection } from "../ui/List";
import { Avatar } from "../ui/Avatar";
import { errorWords } from "./manage/parts";

export function Bots({ navigation }: SettingsProps<"Bots">) {
  const theme = useTheme();
  const { state } = useHub();
  const bots = Object.entries(state.projects ?? {}).filter(([, project]) => project.simpleMode !== undefined);
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" style={{ backgroundColor: theme.bg }}>
      <ListSection plain>
        {bots.sort(([, first], [, second]) => first.title.localeCompare(second.title)).map(([key, project]) => (
          <ListRow key={key} title={project.title} mark={<Avatar picture={project} name={project.title} size={28} />} tint={theme.bg}
            value={project.simpleMode ? "Simple" : undefined} onPress={() => navigation.navigate("Bot", { key, title: project.title })} />
        ))}
      </ListSection>
    </ScrollView>
  );
}

export function Bot({ route }: SettingsProps<"Bot">) {
  const theme = useTheme();
  const { state, session } = useHub();
  const { key } = route.params;
  const project = state.projects?.[key];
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
            disabled={project?.simpleMode === undefined || saving || state.hub.phase !== "live"} onValueChange={(next) => void change(next)} />
        } />
      </ListSection>
    </ScrollView>
  );
}
