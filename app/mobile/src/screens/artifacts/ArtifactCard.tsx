// A report's card in the chat: its format's tile, its title over its format, version and who. Tapping it opens that
// version over the chat's Info, as a link to it does. Publishing posts nothing in the chat: a lead's message shows a
// card for each report its words link (LinkedReports), under its bubbles: drawn at once from the link, then filled
// in from the chat's list of reports (ReportsList, which the chat reads only once a message links one), at the same
// size, so nothing in the chat moves. A card a hub posted on publishing before still shows, with its time.
import { createContext, useContext, useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { linkUrls } from "../../markdown";
import { shape, space, type, useTheme } from "../../theme";
import { PRESSED_OPACITY } from "../../ui/motion";
import { SkeletonBlock } from "../../ui/Skeleton";
import { ArtifactTile } from "./Artifacts";
import { cardLine, linkedCard, linkedReports, type ArtifactFormat, type ArtifactPublished, type ReportsState } from "./model";

/**
 * One line of title over one line of words, so a card is the same height whatever it says: a linked report's card
 * drawn from its link fills in without moving anything. `line` undefined: a quiet bar holds the line's place, in a
 * line of the same type, so it is that line's height at every text size.
 */
function Card({ title, format, line, onPress }: { title: string; format: ArtifactFormat; line: string | undefined; onPress: () => void }) {
  const t = useTheme();
  return (
    <View style={styles.row}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={line === undefined ? title : `${title}, ${line}`}
        accessibilityHint="Opens it"
        onPress={onPress}
        style={({ pressed }) => [styles.card, { backgroundColor: t.surface }, pressed && { opacity: PRESSED_OPACITY }]}
      >
        <ArtifactTile format={format} size={34} />
        <View style={styles.words}>
          <Text style={[type.body, styles.title, { color: t.label }]} numberOfLines={1}>
            {title}
          </Text>
          <View>
            <Text style={[type.footnote, { color: t.secondary }]} numberOfLines={1}>
              {line ?? "\u00A0"}
            </Text>
            {line === undefined ? (
              <View style={styles.placeholder} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                <SkeletonBlock width="70%" height={10} radius={10 / 2} />
              </View>
            ) : null}
          </View>
        </View>
      </Pressable>
    </View>
  );
}

/** A chat line a hub posted when the report was published (before reports showed only where linked). */
export function ArtifactCard({ published, when, onPress }: { published: ArtifactPublished; when: string; onPress: () => void }) {
  return <Card title={published.title} format={published.format} line={`${cardLine(published)}, ${when}`} onPress={onPress} />;
}

/** The chat's reports, as its cards read them (the chat provides it); elsewhere none are known. */
export const ReportsList = createContext<ReportsState>({ kind: "unknown" });

/**
 * The cards of the reports a lead's message links, each once, in its order: drawn with the message from its links, and
 * filled in once the chat's reports are read, the same size throughout.
 */
export function LinkedReports({ text, onOpen }: { text: string; onOpen: (name: string, version: number | undefined) => void }) {
  const reports = useContext(ReportsList);
  const links = useMemo(() => (text.includes("artifact:") ? linkedReports(linkUrls(text)) : []), [text]);
  return links.map((l) => {
    const card = linkedCard(l, reports);
    return <Card key={`${l.name}@${String(l.version ?? "")}`} title={card.title} format={card.format} line={card.line} onPress={() => onOpen(l.name, l.version)} />;
  });
}

const styles = StyleSheet.create({
  row: { paddingTop: space.sm, alignItems: "flex-start" },
  card: { flexDirection: "row", alignItems: "center", gap: space.md, width: "80%", borderRadius: shape.card, borderCurve: "continuous", paddingVertical: 10, paddingLeft: 10, paddingRight: space.lg },
  words: { flexShrink: 1, flexGrow: 1, gap: 1 },
  title: { fontWeight: "600" },
  placeholder: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, justifyContent: "center" },
});
