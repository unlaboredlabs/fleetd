// What the hub finds for the chats list's search (found.ts): asked once the typing rests, and the rows of the reports
// and files it found, over the messages: the title with the words in bold, the bot, when, and the words' line in it.
import { memo, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { FIND_MAX, FIND_REST_MS, markedPieces } from "../chatFind";
import { listTime } from "../chatView";
import { glyphOf } from "../desktop";
import { foundOf, type Found, type FoundItem } from "../found";
import type { Marks } from "../search";
import type { Session } from "../session";
import { shape, space, type, useTheme } from "../theme";
import { haptics } from "../ui/haptics";
import { Icon } from "../ui/Icon";
import { GLYPHS } from "../ui/Media";
import { ArtifactTile } from "./artifacts/Artifacts";
import { useOpenFile } from "./artifacts/useOpenFile";
import { useNow } from "./time";

/** The hub's answer for `query`; the last one stays while the next is on its way, so the rows don't blink. */
export const useFound = (session: Session, query: string, on: boolean): { readonly found: Found | undefined; readonly asking: boolean; readonly failed: boolean } => {
  const [got, setGot] = useState<{ readonly words: string; readonly found: Found | undefined; readonly failed: boolean }>();
  const asked = useRef(0);
  // One letter finds everything.
  const words = on && query.length > 1 ? query.slice(0, FIND_MAX) : "";
  useEffect(() => {
    const n = ++asked.current;
    if (words === "") return setGot(undefined);
    const rest = setTimeout(() => {
      void session.findEverywhere(words).then((r) => {
        if (asked.current !== n) return;
        setGot({ words, failed: !r.ok, found: r.ok ? foundOf(r.output, session.state.projects ?? {}, session.state.me) : undefined });
      });
    }, FIND_REST_MS);
    return () => clearTimeout(rest);
  }, [session, words]);
  if (words === "") return { found: undefined, asking: false, failed: false };
  return { found: got?.found, asking: got?.words !== words, failed: got?.words === words && got.failed };
};

/** A text with the words that were looked for in bold. */
export function Marked({ text, marks }: { text: string; marks: Marks }) {
  const t = useTheme();
  return markedPieces(text, marks).map((p, i) =>
    p.marked ? (
      <Text key={i} style={[styles.mark, { color: t.label }]}>
        {p.text}
      </Text>
    ) : (
      p.text
    ),
  );
}

export const FoundRow = memo(function FoundRow({ item, bot, onReport }: { item: FoundItem; bot: string; onReport: (key: string, name: string) => void }) {
  const t = useTheme();
  const now = useNow();
  const file = useOpenFile(item.key);
  const when = listTime(item.at, now);
  const glyph = item.t === "file" ? GLYPHS[glyphOf(item.file.mime)] : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[item.title, bot, when, item.line?.text].filter((w) => w !== undefined && w !== "").join(", ")}
      accessibilityHint="Opens it"
      disabled={file.busy}
      onPress={() => {
        if (item.t === "file") return file.open(item.file);
        haptics.tap();
        onReport(item.key, item.name);
      }}
    >
      {({ pressed }) => (
        <View style={[styles.row, pressed && { backgroundColor: t.fillQuiet }]}>
          <View style={styles.lead}>
            {glyph === undefined ? (
              <ArtifactTile format={item.t === "report" ? item.format : "markdown"} size={34} />
            ) : (
              <View style={[styles.tile, { backgroundColor: glyph.tint(t) }]}>
                <Icon name={glyph.icon} size={19} color="#FFFFFF" />
              </View>
            )}
          </View>
          <View style={styles.body}>
            <View style={styles.top}>
              <Text style={[type.body, styles.title, { color: t.label }]} numberOfLines={2}>
                <Marked text={item.title} marks={item.marks} />
              </Text>
              <Text style={[type.footnote, { color: t.secondary }, file.busy && styles.hidden]}>{when}</Text>
              {file.busy ? <ActivityIndicator size="small" color={t.secondary} style={styles.busy} /> : null}
            </View>
            <Text style={[type.footnote, { color: t.secondary }]} numberOfLines={1}>
              {bot}
            </Text>
            {item.line === undefined ? null : (
              <Text style={[type.subhead, { color: t.secondary }]} numberOfLines={2}>
                <Marked text={item.line.text} marks={item.line.marks} />
              </Text>
            )}
          </View>
        </View>
      )}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", gap: space.md, paddingHorizontal: space.lg, paddingVertical: 10 },
  // As wide as a message's avatar under it, so the words line up.
  lead: { width: 44, alignItems: "center", paddingTop: 2 },
  tile: { width: 34, height: 34, borderRadius: shape.tile, alignItems: "center", justifyContent: "center" },
  body: { flex: 1, gap: 2 },
  top: { flexDirection: "row", alignItems: "baseline", gap: space.sm },
  title: { flex: 1 },
  // The time keeps its place while the file opens, so the row's words don't move.
  hidden: { opacity: 0 },
  busy: { position: "absolute", right: 0, top: 0 },
  mark: { fontWeight: "600" },
});
