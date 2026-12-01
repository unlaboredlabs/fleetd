// A report's card in the chat: its format's tile, its title over its format, version and who. Tapping it opens that
// version over the chat's Info, as a link to it does. Publishing posts nothing in the chat: a lead's message shows a
// card for each report its words link (LinkedReports), under its bubbles, from the chat's list of reports
// (ReportsList, which the chat reads only once a message links one). A card a hub posted on publishing before still
// shows, with its time.
import { createContext, useContext, useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { linkUrls } from "../../markdown";
import { space, type, useTheme } from "../../theme";
import { PRESSED_OPACITY } from "../../ui/motion";
import { ArtifactTile } from "./Artifacts";
import { cardLine, linkedLine, linkedReports, type ArtifactFormat, type ArtifactPublished, type ArtifactSummary } from "./model";

function Card({ title, format, line, onPress }: { title: string; format: ArtifactFormat; line: string; onPress: () => void }) {
  const t = useTheme();
  return (
    <View style={styles.row}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}, ${line}`}
        accessibilityHint="Opens it"
        onPress={onPress}
        style={({ pressed }) => [styles.card, { backgroundColor: t.surface }, pressed && { opacity: PRESSED_OPACITY }]}
      >
        <ArtifactTile format={format} size={34} />
        <View style={styles.words}>
          <Text style={[type.body, styles.title, { color: t.label }]} numberOfLines={2}>
            {title}
          </Text>
          <Text style={[type.footnote, { color: t.secondary }]} numberOfLines={2}>
            {line}
          </Text>
        </View>
      </Pressable>
    </View>
  );
}

/** A chat line a hub posted when the report was published (before reports showed only where linked). */
export function ArtifactCard({ published, when, onPress }: { published: ArtifactPublished; when: string; onPress: () => void }) {
  return <Card title={published.title} format={published.format} line={`${cardLine(published)} · ${when}`} onPress={onPress} />;
}

/** The chat's reports, by name, once read; undefined while they aren't (or the hub can't say), when no card shows. */
export const ReportsList = createContext<ReadonlyMap<string, ArtifactSummary> | undefined>(undefined);

/** The cards of the reports a lead's message links, each once, in its order: one the chat doesn't have shows none. */
export function LinkedReports({ text, onOpen }: { text: string; onOpen: (name: string, version: number | undefined) => void }) {
  const list = useContext(ReportsList);
  const links = useMemo(() => (text.includes("artifact:") ? linkedReports(linkUrls(text)) : []), [text]);
  if (list === undefined || links.length === 0) return null;
  return links.map((l) => {
    const newest = list.get(l.name)?.newest;
    return newest === undefined ? null : (
      <Card key={`${l.name}@${String(l.version ?? "")}`} title={newest.title} format={newest.format} line={linkedLine(newest, l.version)} onPress={() => onOpen(l.name, l.version)} />
    );
  });
}

const styles = StyleSheet.create({
  row: { paddingTop: space.sm, alignItems: "flex-start" },
  card: { flexDirection: "row", alignItems: "center", gap: space.md, width: "80%", borderRadius: 18, borderCurve: "continuous", paddingVertical: 10, paddingLeft: 10, paddingRight: space.lg },
  words: { flexShrink: 1, gap: 1 },
  title: { fontWeight: "600" },
});
