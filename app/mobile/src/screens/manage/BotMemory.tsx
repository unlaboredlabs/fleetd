import { useFocusEffect } from "@react-navigation/native";
import { useCallback, useMemo, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { botMemoryClient, FOLD, folded, HELD_FOLD, heldDetail, type BotMemory as Read, type HeldShape } from "../../botMemory";
import type { MemoryChange } from "../../desktop";
import { useHub, type ChatInfoProps } from "../../hubContext";
import { refOf } from "../../store";
import { space, type, useTheme } from "../../theme";
import { Button } from "../../ui/Button";
import { haptics } from "../../ui/haptics";
import { ListRow, ListSection } from "../../ui/List";
import { errorWords, Problem, useBotLocked } from "./parts";

const lines = (n: number) => `${String(n)} ${n === 1 ? "line" : "lines"}`;

export function BotMemory({ route, navigation }: ChatInfoProps<"Memory">) {
  const t = useTheme();
  const { session } = useHub();
  const key = route.params.key;
  const ref = refOf(key);
  const client = useMemo(() => botMemoryClient(session), [session]);
  const locked = useBotLocked();
  const [mem, setMem] = useState<Read | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [reading, setReading] = useState(false);

  const read = useCallback(() => {
    setReading(true);
    void client.read(refOf(key)).then((r) => {
      setReading(false);
      if (r.ok) setMem(r.value);
      else setProblem(errorWords(r.error));
    });
  }, [client, key]);
  useFocusEffect(read);

  // Answered one at a time, in order; the first refusal stops the rest and says why.
  const answer = async (hs: readonly HeldShape[], keep: boolean) => {
    haptics.tap();
    setBusy(hs.length === 1 ? (hs[0]?.messageId ?? null) : "all");
    setProblem(undefined);
    for (const h of hs) {
      const r = await client.answer(ref, h.messageId, keep);
      if (!r.ok) {
        haptics.warning();
        setProblem(errorWords(r.error));
        break;
      }
    }
    setBusy(null);
    read();
  };

  const undo = async (change: MemoryChange) => {
    haptics.tap();
    setBusy(change.messageId);
    setProblem(undefined);
    const r = await client.undo(change.projectRef, change.messageId);
    if (!r.ok) {
      haptics.warning();
      setProblem(errorWords(r.error));
    }
    setBusy(null);
    read();
  };

  const held = mem?.held ?? [];
  const changes = mem?.changes ?? [];
  const files = mem?.files ?? [];
  const core = files.find((f) => f.topic === undefined);
  const topics = files.filter((f) => f.topic !== undefined && f.lines.length > 0);
  const { page, topic } = route.params;
  const file = topic === undefined ? core : topics.find((entry) => entry.topic === topic);
  const overview = page === undefined && topic === undefined;
  const heldFold = folded(held, HELD_FOLD, !overview);
  const changesFold = folded(changes, 5, !overview);
  const coreFold = folded(file?.lines ?? [], FOLD, !overview);
  return (
    <ScrollView style={{ backgroundColor: t.grouped }} contentContainerStyle={{ paddingBottom: space.xxl }} contentInsetAdjustmentBehavior="automatic" refreshControl={<RefreshControl refreshing={reading && mem !== undefined} onRefresh={read} />}>
      <Problem text={problem} />
      {(overview || page === "Waiting for an admin") && held.length > 0 ? (
        <ListSection
          header={`Waiting for an admin (${held.length})`}
          footer={locked ? "Only an owner or admin can allow fewer checks or more automatic merges." : "These changes allow fewer checks or more automatic merges. They only apply once kept."}
        >
          {heldFold.shown.map((item) => <Held key={item.messageId} held={item} locked={locked} busy={busy} onAnswer={(keep) => void answer([item], keep)} />)}
          {heldFold.more > 0 ? <ListRow title={`View all ${held.length}`} onPress={() => navigation.push("Memory", { key, page: "Waiting for an admin" })} /> : null}
          {locked || held.length < 2 ? null : <ListRow title={busy === "all" ? "Keeping…" : `Keep All ${held.length}`} chevron={false} off={busy !== null} onPress={() => busy === null && void answer(held, true)} />}
        </ListSection>
      ) : null}
      {mem !== undefined && ((overview && files.every((entry) => entry.lines.length === 0)) || (!overview && (topic !== undefined || page === "Always on") && !file?.lines.length)) ? (
        <ListSection plain><ListRow title="Nothing remembered yet" /></ListSection>
      ) : null}
      {mem !== undefined && page === "Waiting for an admin" && held.length === 0 ? <ListSection plain><ListRow title="Nothing waiting" /></ListSection> : null}
      {overview && topics.length > 0 ? (
        <ListSection header="Topics" footer="Read only when the topic comes up.">
          {topics.map((entry) => <ListRow key={entry.topic} title={entry.topic ?? ""} value={lines(entry.lines.length)} onPress={() => navigation.push("Memory", { key, topic: entry.topic ?? "" })} />)}
        </ListSection>
      ) : null}
      {(overview || page === "Always on" || topic !== undefined) && file !== undefined && file.lines.length > 0 ? (
        <ListSection {...(overview ? { header: "Always on" } : { plain: true })}>
          {coreFold.shown.map((line, index) => (
            <View key={index} style={styles.row}>
              <Text style={[type.body, { color: t.label }]} selectable>{line.text}</Text>
              {line.by === undefined ? null : <Text style={[type.footnote, { color: t.quiet }]}>From {line.by}</Text>}
            </View>
          ))}
          {coreFold.more > 0 ? <ListRow title={`View all ${lines(file.lines.length)}`} onPress={() => navigation.push("Memory", { key, page: "Always on" })} /> : null}
        </ListSection>
      ) : null}
      {(overview || page === "Recent changes") && changes.length > 0 ? (
        <ListSection header="Recent changes">
          {changesFold.shown.map((change) => <ChangeRow key={change.messageId} change={change} busy={busy} onUndo={() => void undo(change)} />)}
          {changesFold.more > 0 ? <ListRow title={`View all ${changes.length} changes`} onPress={() => navigation.push("Memory", { key, page: "Recent changes" })} /> : null}
        </ListSection>
      ) : null}
    </ScrollView>
  );
}

function Held({ held: item, locked, busy, onAnswer }: { held: HeldShape; locked: boolean; busy: string | null; onAnswer: (keep: boolean) => void }) {
  const theme = useTheme();
  return (
    <View style={styles.row}>
      <Text style={[type.body, { color: theme.label }]}>{item.text}</Text>
      <Text style={[type.footnote, { color: theme.secondary }]}>{heldDetail(item)}</Text>
      {locked ? null : (
        <View style={styles.actions}>
          <Button label="Keep" kind="tinted" size="small" busy={busy === item.messageId} disabled={busy !== null} onPress={() => onAnswer(true)} />
          <Button label="Don't Keep" kind="plain" size="small" disabled={busy !== null} onPress={() => onAnswer(false)} />
        </View>
      )}
    </View>
  );
}

function isChangeUndone(c: MemoryChange): boolean {
  if (c.remembered !== undefined) return c.remembered.undone === true || c.remembered.hold === "dropped";
  if (c.memoryRefreshed !== undefined) {
    const total = c.memoryRefreshed.total ?? c.memoryRefreshed.items.length;
    const undone = c.memoryRefreshed.undone ?? c.memoryRefreshed.items.filter((i) => i.undone === true).length;
    return total > 0 && undone >= total;
  }
  return false;
}

function ChangeRow({ change, busy, onUndo }: { change: MemoryChange; busy: string | null; onUndo: () => void }) {
  const t = useTheme();
  const undone = isChangeUndone(change);
  return (
    <View style={styles.row}>
      <Text style={[type.body, { color: undone ? t.secondary : t.label }]}>
        {change.text}
      </Text>
      <View style={styles.actions}>
        {undone ? (
          <Text style={[type.footnote, { color: t.tertiary }]}>Undone</Text>
        ) : (
          <Button
            label={change.memoryRefreshed !== undefined ? "Undo All" : "Undo"}
            kind="plain"
            size="small"
            busy={busy === change.messageId}
            disabled={busy !== null}
            onPress={onUndo}
          />
        )}
      </View>
    </View>
  );
}


const styles = StyleSheet.create({
  row: { gap: 2, paddingHorizontal: space.lg, paddingVertical: 11 },
  actions: { flexDirection: "row", gap: space.sm, marginTop: space.sm },
});
