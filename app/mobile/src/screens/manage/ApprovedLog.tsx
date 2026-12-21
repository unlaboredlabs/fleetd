// What ran without asking, whole, pushed from Approvals' "Show all" (W601): the log in pages from the newest, the next
// older page read as it scrolls near the end, repeats of the same action one row with their count, each opening its
// line in the chat. Approvals itself shows only the newest few (`approvedRows`), so a busy project's log never takes
// over that screen.
import { memo, useCallback, useMemo, useState } from "react";
import { ActivityIndicator, FlatList, RefreshControl, View } from "react-native";
import { listTime, type Clock } from "../../chatView";
import { addApprovedPage, foldApproved, logWhy, timesWord, type ApprovedPages, type ApprovedRow } from "../../desktop";
import { useSession, type ChatInfoProps } from "../../hubContext";
import { refOf, type Key } from "../../store";
import { space, useTheme } from "../../theme";
import { ListRow, ListSection, listStyles, Plain } from "../../ui/List";
import { useNow } from "../time";
import { readApprovedPage } from "./api";
import { errorWords, Problem, useRead } from "./parts";

const ApprovedRowItem = memo(function ApprovedRowItem({ row, now, onOpen }: { row: ApprovedRow; now: Clock; onOpen: (messageId: string) => void }) {
  const { entry: e, count } = row;
  const messageId = e.messageId;
  const times = timesWord(count);
  return (
    <ListRow
      title={e.what.replace(/`/gu, "")}
      detail={`${listTime(e.at, now)}, ${logWhy(e)}`}
      {...(times === undefined ? {} : { value: times })}
      {...(messageId === undefined ? {} : { onPress: () => onOpen(messageId) })}
    />
  );
});

/** One row per folded run: the action, its latest time with why, and how many times it ran in a row. */
export const approvedRows = (rows: ReadonlyArray<ApprovedRow>, now: Clock, open: (messageId: string) => void) =>
  rows.map((row, i) => <ApprovedRowItem key={`${row.entry.at}-${String(i)}`} row={row} now={now} onOpen={open} />);

export function ApprovedLog({ navigation, route }: ChatInfoProps<"ApprovedLog">) {
  const t = useTheme();
  const now = useNow();
  const session = useSession();
  const key: Key = route.params.key;
  const ref = useMemo(() => refOf(key), [key]);
  const first = useRead(() => readApprovedPage(session, ref), [session, key]);
  // The older pages read after the first, and the one being read.
  const [older, setOlder] = useState<ApprovedPages | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const head = first.value?.ok === true ? first.value.value : undefined;
  const pages = useMemo(() => (head === undefined ? undefined : older === null ? head : addApprovedPage(head, older)), [head, older]);
  const folded = useMemo(() => (pages === undefined ? [] : foldApproved(pages.log)), [pages]);

  const more = useCallback(async () => {
    const before = pages?.older;
    if (before === undefined || busy) return;
    setBusy(true);
    setProblem(undefined);
    const r = await readApprovedPage(session, ref, before);
    setBusy(false);
    if (!r.ok) setProblem(`Couldn't read older ones: ${errorWords(r.error)}`);
    else setOlder((was) => (was === null ? r.value : addApprovedPage(was, r.value)));
  }, [pages?.older, busy, session, ref]);

  const reload = useCallback(() => {
    setOlder(null);
    setProblem(undefined);
    first.reload();
  }, [first.reload]);

  const openChat = useCallback((messageId: string) => navigation.navigate("Chat", { key, messageId }), [navigation, key]);

  const renderItem = useCallback(
    ({ item }: { item: ApprovedRow }) => (
      <View style={listStyles.plainWrap}>
        <ApprovedRowItem row={item} now={now} onOpen={openChat} />
      </View>
    ),
    [now, openChat],
  );

  return (
    <Plain.Provider value={true}>
      <FlatList
        data={folded}
        keyExtractor={(item, i) => `${item.entry.at}-${String(i)}`}
        renderItem={renderItem}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: space.xxl, paddingTop: space.xl }}
        style={{ backgroundColor: t.grouped }}
        onEndReached={() => {
          if (problem === undefined) void more();
        }}
        onEndReachedThreshold={0.4}
        initialNumToRender={16}
        maxToRenderPerBatch={16}
        windowSize={9}
        refreshControl={<RefreshControl refreshing={false} onRefresh={reload} tintColor={t.secondary} />}
        ListHeaderComponent={first.value?.ok === false ? <Problem text={errorWords(first.value.error)} /> : undefined}
        ListEmptyComponent={
          pages === undefined ? (
            first.value === undefined ? <ActivityIndicator style={{ marginTop: space.xl }} color={t.secondary} /> : undefined
          ) : (
            <View style={listStyles.plainWrap}>
              <ListRow title="Nothing yet" />
            </View>
          )
        }
        ListFooterComponent={
          <>
            <Problem text={problem} />
            {pages?.older === undefined ? null : busy ? (
              <ActivityIndicator style={{ marginVertical: space.lg }} color={t.secondary} />
            ) : (
              <ListSection>
                <ListRow title="Show older" onPress={() => void more()} />
              </ListSection>
            )}
          </>
        }
      />
    </Plain.Provider>
  );
}
