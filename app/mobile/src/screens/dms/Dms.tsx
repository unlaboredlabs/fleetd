// A project's DMs between agents, pushed from its Info's Agents section: every DM its agents sent each other, newest
// first, each a row with who to whom and when, its opening words, and what became of it (delivered, held, woke it,
// didn't wake it, not sent). Tapping one opens its full text and who got it when (Dm.tsx). The older ones come as the list
// nears its end; the newest page reads again on a DM or a receipt in the project and on coming back to it, and goes
// over the log as shown, every row read before staying. Read-only.
import { useFocusEffect } from "@react-navigation/native";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import { listTime } from "../../chatView";
import { useHubSelect, useSession, type ChatInfoProps } from "../../hubContext";
import { space, type, useTheme } from "../../theme";
import { haptics } from "../../ui/haptics";
import { Icon } from "../../ui/Icon";
import { listStyles } from "../../ui/List";
import { Names } from "../../ui/Names";
import { EmptyState } from "../../ui/States";
import { errorWords, Problem, useRead } from "../manage/parts";
import { useNow } from "../time";
import { invalidateDms, peekDms, readDms } from "./api";
import { opening, route as routeLine, rowLabel, rowOutcome, touchesDms, withNewest, withOlder, type AgentMessage, type DmLog } from "./model";

export function Dms({ navigation, route }: ChatInfoProps<"Dms">) {
  const t = useTheme();
  const now = useNow();
  const session = useSession();
  const key = route.params.key;
  const p = useHubSelect((s) => s.projects?.[key]);
  const first = useRead(
    () => (p === undefined ? Promise.resolve(undefined) : readDms(session, p)),
    [session, p?.machineId, p?.projectId],
    () => (p === undefined ? undefined : peekDms(session, p)),
  );
  // The whole log as shown: each newest page read goes over it (withNewest), each older one under it (withOlder).
  const [log, setLog] = useState<DmLog | null>(() => {
    const cached = first.value?.ok === true ? first.value.value : undefined;
    return cached === undefined ? null : withNewest(null, cached);
  });
  const [reading, setReading] = useState(false);
  const [olderError, setOlderError] = useState<string | undefined>(undefined);
  // Another project's (or hub's) log starts over.
  const prevKey = useRef(`${p?.machineId ?? ""}/${p?.projectId ?? ""}`);
  useEffect(() => {
    const nextKey = `${p?.machineId ?? ""}/${p?.projectId ?? ""}`;
    if (prevKey.current !== nextKey) {
      prevKey.current = nextKey;
      setLog(null);
      setOlderError(undefined);
    }
  }, [session, p?.machineId, p?.projectId]);
  useEffect(() => {
    const page = first.value?.ok === true ? first.value.value : undefined;
    if (page !== undefined) setLog((shown) => withNewest(shown, page));
  }, [first.value]);
  useDmsChanged(p === undefined ? undefined : { machineId: p.machineId, projectId: p.projectId }, first.reload);
  // A newest read that failed is said under the log, which stays as it was.
  const failed = first.value?.ok === false ? first.value.error : undefined;
  const messages = log?.messages ?? [];
  const more = log?.more === true;

  const busy = useRef(false);
  const readOlder = useCallback(() => {
    const oldest = messages[messages.length - 1];
    if (p === undefined || !more || busy.current || oldest === undefined) return;
    busy.current = true;
    setReading(true);
    void readDms(session, p, oldest.id).then((r) => {
      busy.current = false;
      setReading(false);
      if (!r.ok) return setOlderError(`Couldn't read older DMs: ${errorWords(r.error)}`);
      setOlderError(undefined);
      setLog((shown) => (shown === null ? shown : withOlder(shown, r.value)));
    });
  }, [messages, more, p, session]);

  const openDm = useCallback(
    (m: AgentMessage) => {
      haptics.tap();
      navigation.navigate("Dm", { key, message: m });
    },
    [navigation, key],
  );

  const renderItem = useCallback(
    ({ item }: { item: AgentMessage }) => (
      <View style={listStyles.plainWrap}>
        <DmRow message={item} when={listTime(item.sentAt, now)} onOpen={openDm} />
      </View>
    ),
    [now, openDm],
  );

  const onRefresh = useCallback(() => {
    if (p !== undefined) invalidateDms(session, p);
    first.reload();
  }, [session, p, first.reload]);

  if (p === undefined) return <EmptyState icon="folder" title="Not Here" body="The workspace doesn't list it any more." />;
  return (
    <FlatList
      data={messages}
      keyExtractor={(m) => m.id}
      renderItem={renderItem}
      style={{ backgroundColor: t.grouped }}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: space.xxl, paddingTop: space.xl }}
      onEndReached={readOlder}
      onEndReachedThreshold={0.4}
      initialNumToRender={16}
      maxToRenderPerBatch={16}
      windowSize={9}
      refreshControl={<RefreshControl refreshing={false} onRefresh={onRefresh} tintColor={t.secondary} />}
      ListEmptyComponent={
        log === null && failed === undefined ? (
          <ActivityIndicator style={styles.loading} color={t.secondary} />
        ) : log === null && failed !== undefined ? (
          <Problem text={`Couldn't read the DMs: ${errorWords(failed)}`} />
        ) : (
          <EmptyState icon="bubble" title="No DMs Yet" body="When one of its agents writes to another, the DM shows here, with who got it and when. Nobody can edit or delete one." />
        )
      }
      ListFooterComponent={
        messages.length === 0 ? undefined : (
          <>
            {reading ? <ActivityIndicator style={styles.more} color={t.secondary} /> : null}
            <Problem text={olderError ?? (failed === undefined ? undefined : `Couldn't read the newest DMs: ${errorWords(failed)}`)} />
          </>
        )
      }
    />
  );
}

/** A DM's row, as a mail list's: who to whom and when, two lines of its words, and what became of it. */
const DmRow = memo(function DmRow({ message: m, when, onOpen }: { message: AgentMessage; when: string; onOpen: (m: AgentMessage) => void }) {
  const t = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={rowLabel(m, when)} onPress={() => onOpen(m)}>
      {({ pressed }) => (
        <View style={[styles.row, pressed && { backgroundColor: t.fillQuiet }]}>
          <View style={styles.top}>
            <Text style={[type.headline, styles.grow, { color: t.label }]} numberOfLines={1}>
              <Names text={routeLine(m)} plain />
            </Text>
            <Text style={[type.subhead, { color: t.secondary }]}>{when}</Text>
            <Icon name="chevron" size={13} color={t.tertiary} weight="semibold" />
          </View>
          <Text style={[type.subhead, { color: t.secondary }]} numberOfLines={2}>
            <Names text={opening(m.text)} plain />
          </Text>
          {m.to.some((recipient) => recipient.outcome !== "delivered") ? (
            <Text style={[type.footnote, { color: t.quiet }]} numberOfLines={1}>
              {rowOutcome(m)}
            </Text>
          ) : null}
        </View>
      )}
    </Pressable>
  );
});

/** Reads again on a DM or a receipt in this project (debounced), and on coming back to the screen (after a short freshness window). */
export const useDmsChanged = (p: { machineId: string; projectId: string } | undefined, reload: () => void): void => {
  const session = useSession();
  const machineId = p?.machineId;
  const projectId = p?.projectId;
  const lastReloadAt = useRef(Date.now());
  useEffect(() => {
    if (machineId === undefined || projectId === undefined) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = session.onEvent((event) => {
      if (!touchesDms(event, { machineId, projectId })) return;
      invalidateDms(session, { machineId, projectId });
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        lastReloadAt.current = Date.now();
        reload();
      }, 250);
    });
    return () => {
      if (timer !== null) clearTimeout(timer);
      unsub();
    };
  }, [session, machineId, projectId, reload]);
  const shown = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (shown.current && Date.now() - lastReloadAt.current >= 3_000) {
        lastReloadAt.current = Date.now();
        reload();
      }
      shown.current = true;
    }, [reload]),
  );
};

const styles = StyleSheet.create({
  loading: { marginTop: 64 },
  more: { marginTop: space.lg },
  row: { gap: 4, paddingVertical: 12 },
  top: { flexDirection: "row", alignItems: "center", gap: space.sm },
  grow: { flex: 1 },
});
