// A bot's own screen, opened from its chat's header, as a contact's in a chat app: only what a person acts on away from a
// desk, in the desktop Settings' document look (List.tsx plain sections). Its search bar searches the whole chat on the
// workspace (ChatFind.tsx), with filters in the bar's menu; while it's in use the page gives way to the hits. Then its
// avatar and name (tapping the avatar, or Edit under it, opens its icon's sheet: its bot, or a photo: IconPicker.tsx);
// what runs there now (Agents: the lead's state, its agents, those that ended in the last day, then the DMs its agents
// sent each other: screens/dms); its To-do (its checklist); then Who merges (WhoMerges.tsx), its Memory while lines wait
// for this person's OK, its Screens (ScreenList.tsx) and the chat's Artifacts (screens/artifacts). Archive Bot and
// Delete Bot are quiet links at the foot; Delete opens a sheet that erases everything fleetd keeps for it, with a
// tickbox for its folder, once its name is typed (TypedDelete). Its name, repos, setup, AI picks, approvals,
// payments, vault, skills, check-in and browser sign-ins are the desktop's and the web's.
import { StackActions } from "@react-navigation/native";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import type { NativeStackHeaderItem } from "@react-navigation/native-stack";
import { asks, HAS_ORDER, HAS_WORDS, NO_QUERY, othersOf, toggleHas, WHEN_WORDS, type FindFrom, type FindQuery, type FindWhen } from "../../chatFind";
import { findPinsShown } from "../../messagePins";
import { DaySheet, FindView, useChatFind } from "./ChatFind";
import { returnToChat } from "./returnToChat";
import { listTime } from "../../chatView";
import { BOT_ADMIN_ONLY, isArchived, mergesOf, repoText, stoppedOf, TO_MERGE, yoursToMerge, type ProjectSummary, type TodoItem } from "../../desktop";
import { everyoneIn } from "../../../../desktop/src/shared/pairing";
import { heldForMe, heldValue } from "../../botMemory";
import { mine, waitingOn } from "../../lists";
import { keyOf } from "../../projectKey";
import { shallowEqual, useHubMeta, useHubSelect, useSession, type ChatInfoProps } from "../../hubContext";
import { space, type, useTheme } from "../../theme";
import { searchColors } from "../../ui/searchColors";
import { haptics } from "../../ui/haptics";
import { Icon } from "../../ui/Icon";
import { ListRow, ListSection } from "../../ui/List";
import { EmptyState } from "../../ui/States";
import { useNow } from "../time";
import { deleteProject, readForDelete, readInfo, setArchived, withPart, type Info as InfoRead } from "./api";
import { agentGroups, agentsListed, checklist, endedDetail, deleteBlocked, deleteWords, glanceOf, machineName, merges, mergesByDay, openChanges, runningFor, type AgentLine, type DeleteWords } from "./model";
import { AgentLive, Hero, Landed } from "./InfoHero";
import { useBot } from "../../ui/botState";
import { OpenModels, useEndsStop } from "../../ui/OpenModels";
import { errorWords, Problem, useBotLocked, useOnReturn } from "./parts";
import { artifactsShown } from "../artifacts/model";
import { countValue, dmsShown } from "../dms/model";
import { TypedDelete } from "./TypedDelete";
import { SimpleInfo } from "./SimpleInfo";

/** Each project's screen as last read this launch: it opens on that at once, as chat apps' profiles do, while its reads go again. */
const lastRead = new Map<string, InfoRead>();
const lastReadAt = new Map<string, number>();
/** Focus returns within this window keep the fresh read instead of firing another fan-out. */
const FOCUS_FRESH_MS = 5_000;
const EMPTY_OTHERS: readonly { personId: string; name: string }[] = [];

/**
 * The screen's reads, coalesced per frame over what was last read; `reading` until all have landed.
 * A failure said by the last read goes until one of these fails again.
 */
const useInfo = (
  key: string,
  read: (part: (got: InfoRead) => void) => Promise<InfoRead>,
  deps: readonly unknown[],
): { value: InfoRead | undefined; reading: boolean; reload: (force?: boolean) => void } => {
  const shown = useRef(lastRead.get(key));
  const [value, setValue] = useState(shown.current);
  const [reading, setReading] = useState(true);
  const gen = useRef(0);
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // `read` is new on each render; what it reads is in `deps`.
  const run = useCallback(read, deps);
  const reload = useCallback(
    (force = true) => {
      if (!force) {
        const at = lastReadAt.get(key);
        if (at !== undefined && Date.now() - at < FOCUS_FRESH_MS && shown.current?.error === undefined) return;
      }
      const mine = ++gen.current;
      if (flushTimer.current !== null) {
        clearTimeout(flushTimer.current);
        flushTimer.current = null;
      }
      const commit = () => {
        flushTimer.current = null;
        if (mine === gen.current && shown.current !== undefined) setValue(shown.current);
      };
      const putNow = (v: InfoRead) => {
        shown.current = v;
        lastRead.set(key, v);
        setValue(v);
      };
      if (shown.current?.error !== undefined) {
        const { error: _error, ...rest } = shown.current;
        putNow(rest);
      }
      setReading(true);
      void run((got) => {
        if (mine !== gen.current) return;
        shown.current = withPart(shown.current ?? {}, got);
        lastRead.set(key, shown.current);
        // Coalesce RPCs landing within one frame (16ms) into a single React render.
        if (flushTimer.current === null) flushTimer.current = setTimeout(commit, 16);
      }).then(() => {
        if (mine !== gen.current) return;
        if (flushTimer.current !== null) {
          clearTimeout(flushTimer.current);
          flushTimer.current = null;
        }
        lastReadAt.set(key, Date.now());
        if (shown.current !== undefined) setValue(shown.current);
        setReading(false);
      });
    },
    [run, key],
  );
  useEffect(() => {
    reload(true);
    return () => {
      gen.current++;
      if (flushTimer.current !== null) {
        clearTimeout(flushTimer.current);
        flushTimer.current = null;
      }
    };
  }, [reload]);
  return { value, reading, reload };
};

export function AgentGroup({ navigation, route }: ChatInfoProps<"AgentGroup">) {
  const { key, group, agents } = route.params;
  const now = useNow();
  const theme = useTheme();
  return (
    <FlatList
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.history}
      data={agents}
      keyExtractor={(agent) => agent.id}
      ListHeaderComponent={group === "Finished" ? <Text style={[type.subhead, { color: theme.secondary }]}>Last 24 hours</Text> : undefined}
      renderItem={({ item }) => (
        <ListRow
          title={item.title}
          detail={group === "Idle" ? item.status : item.reason ?? endedDetail(item.model, item.endedAt === undefined ? undefined : listTime(item.endedAt, now))}
          status
          value={group === "Finished" && item.state !== "done" ? item.status : undefined}
          issue={item.state === "failed" ? "danger" : undefined}
          onPress={() => navigation.push("Agent", { key, laneId: item.id, taskId: item.taskId, title: item.title })}
        />
      )}
    />
  );
}

export function Info({ navigation, route }: ChatInfoProps<"Info">) {
  const t = useTheme();
  const key = route.params.key;
  const slice = useHubSelect(
    (s) => ({ project: s.projects?.[key], loaded: s.projects !== undefined }),
    shallowEqual,
  );
  const project = slice?.project;
  const loaded = slice?.loaded ?? false;
  const title = project?.simpleMode ? project.title : "Info";
  useLayoutEffect(() => navigation.setOptions({ title }), [navigation, title]);
  if (project === undefined) {
    return (
      <View style={[styles.fill, { backgroundColor: t.bg }]}>
        {!loaded ? <ActivityIndicator style={styles.loading} color={t.secondary} /> : <EmptyState icon="folder" title="Not Here" body="The workspace doesn't list it any more." />}
      </View>
    );
  }
  return <Page project={project} navigation={navigation} />;
}

function Page({ project: p, navigation }: { project: ProjectSummary; navigation: ChatInfoProps<"Info">["navigation"] }) {
  const t = useTheme();
  const now = useNow();
  const session = useSession();
  const { paired } = useHubMeta();
  const key = `${p.machineId}/${p.projectId}`;
  const slice = useHubSelect(
    (s) => ({
      machines: s.machines,
      hub: s.hub,
      openItems: s.chatStates[key]?.openItems,
      toMerge: s.chatStates[key]?.toMerge,
      requests: s.requests,
      orders: s.orders,
      me: s.me,
      people: s.people,
    }),
    shallowEqual,
  );
  const machines = slice?.machines ?? [];
  const hub = slice?.hub ?? ({ phase: "unpaired" } as const);
  const openItems = slice?.openItems;
  const requests = slice?.requests;
  const orders = slice?.orders ?? [];
  const me = slice?.me;
  const botState = useBot(key);
  const stop = useHubSelect((s) => stoppedOf(s.chatStates[key]));
  const canEnd = useEndsStop(stop);
  const machine = useMemo(() => machineName(machines, p.machineId, paired.cloud === true), [machines, p.machineId, paired.cloud]);
  const archived = isArchived(p);
  const dms = dmsShown(hub);
  const live = hub.phase === "live";
  const showArtifacts = artifactsShown(hub);
  // Deleting a bot is an admin's: a member sees the row off, with why.
  const locked = useBotLocked();
  // Read again when its machine comes back or goes: what its node holds is as of the read.
  const status = machines.find((m) => m.machineId === p.machineId)?.status;
  // Orders already live in store.orders (orders_board is read at boot and updated by workstream.* events).
  const projectOrders = useMemo(() => orders.filter((o) => keyOf(o.projectRef) === key), [orders, key]);
  // Read again once the link is live: one read before it (a launch opening on the cached chats) answers offline.
  const info = useInfo(
    key,
    (part) => (p.simpleMode ? Promise.resolve({}) : readInfo(session, p, Date.now(), { skills: false, dms }, part)),
    [session, key, dms, live, status, p.simpleMode, slice?.toMerge],
  );
  // Back from a screen it pushed: read again unless just read.
  const { reload } = info;
  useOnReturn(useCallback(() => reload(false), [reload]));
  const [busy, setBusy] = useState<"delete" | "archive" | null>(null);
  const [typing, setTyping] = useState<DeleteWords | null>(null);
  const v = info.value;
  const messages = dms ? (v?.dms ?? 0) : 0;
  // Memory lines waiting for this person's OK, as an owner or admin.
  const heldCount = useMemo(() => heldForMe(openItems, me), [openItems, me]);
  const pending = useMemo(
    () => (requests ?? []).filter((request) => request.state === "open" && keyOf(request.projectRef) === key && mine(request, me)),
    [requests, key, me],
  );
  const kind = useHubSelect((s) => waitingOn(s, key)?.kind);
  // What waits in the chat itself: a change to merge has a line of its own, which opens it, and a block isn't the chat's.
  const waits = kind !== undefined && kind !== "merge" && kind !== "blocked";
  const memory = (
    <ListRow
      title="Memory"
      {...(heldCount > 0 ? { value: heldValue(heldCount), issue: "warning" } : {})}
      {...(live ? { onPress: () => navigation.navigate("Memory", { key }) } : {})}
    />
  );

  // The chat's search: the bar's words and the filters, the hits for them, and the day sheet.
  const searchable = findPinsShown(hub);
  const [query, setQuery] = useState<FindQuery>(NO_QUERY);
  const [searching, setSearching] = useState(false);
  const [picking, setPicking] = useState(false);
  const finding = searchable && (searching || asks(query));
  const found = useChatFind(session, key, query, me);
  // Only subscribe to chat messages while the search bar is active so live streaming ticks never re-render Info.
  const chatMessages = useHubSelect((s) => (finding ? s.chats[key]?.messages : undefined));
  const others = useMemo(() => (finding ? othersOf(chatMessages ?? [], me) : EMPTY_OTHERS), [finding, chatMessages, me]);
  // Only on a hub that searches chats for people: an older one's bar would only fail.
  useLayoutEffect(() => {
    if (!searchable) return;
    navigation.setOptions({
      headerSearchBarOptions: {
        placeholder: "Search",
        // Under the title, tucked away as the page scrolls, as iOS Settings' is: a pill floating at the bottom drew
        // over the page's last rows.
        placement: "stacked",
        hideWhenScrolling: true,
        autoCapitalize: "none",
        ...searchColors(t),
        onFocus: () => setSearching(true),
        onChangeText: (e) => {
          const words = e.nativeEvent.text;
          setQuery((q) => ({ ...q, words }));
        },
        // Cancel ends the search, its filters too, and the page comes back.
        onCancelButtonPress: () => {
          setQuery(NO_QUERY);
          setSearching(false);
        },
      },
    });
  }, [navigation, searchable, t]);
  // The filters, in the bar's own menu while searching, each ticked while it's on (iOS 26).
  const filtered = query.from !== undefined || query.when !== undefined || query.has.length > 0;
  useLayoutEffect(() => {
    if (Platform.OS !== "ios") return;
    // Edit at the bar's end, as a contact's in iOS; the filters there instead while searching.
    navigation.setOptions({
      unstable_headerRightItems: () =>
        finding
          ? [filterMenu(query, setQuery, p.title, others, () => setPicking(true), filtered)]
          : p.simpleMode
            ? []
            : [{ type: "button", label: "Edit", disabled: !live || busy !== null, onPress: () => setTimeout(() => navigation.navigate("Icon", { key }), 0) }],
    });
  }, [navigation, finding, query, p.title, p.simpleMode, others, filtered, live, busy, key]);
  const openHit = (messageId: string) => {
    haptics.tap();
    navigation.navigate(...returnToChat(key, { messageId }));
  };
  const daySheet = (
    <DaySheet
      open={picking}
      onClose={() => setPicking(false)}
      onPick={(day) => {
        setPicking(false);
        setSearching(true);
        setQuery((q) => ({ ...q, when: { t: "day", day } }));
      }}
    />
  );

  const groupedAgents = useMemo(() => agentGroups(v?.agents ?? [], now.nowMs), [v?.agents, now.nowMs]);
  const { attention, active, idle, finished } = groupedAgents;
  const liveAgents = useMemo(() => [...attention, ...active], [attention, active]);
  const glance = useMemo(() => glanceOf(liveAgents, v?.prs ?? [], v?.orders ?? projectOrders, now.nowMs), [liveAgents, v?.prs, v?.orders, projectOrders, now.nowMs]);
  const days = useMemo(() => mergesByDay(v?.prs ?? [], now.nowMs), [v?.prs, now.nowMs]);
  const landed = useMemo(() => merges(v?.prs ?? []), [v?.prs]);
  const list = useMemo(() => checklist(v?.checklist ?? [], v?.checklistTruncated), [v?.checklist, v?.checklistTruncated]);
  const merging = useMemo(() => ((slice?.toMerge ?? 0) > 0 ? yoursToMerge(v?.prs) : []), [slice?.toMerge, v?.prs]);
  const changes = useMemo(() => openChanges((v?.prs ?? []).filter((pr) => !merging.includes(pr))), [v?.prs, merging]);

  const editIcon = useCallback(() => {
    haptics.tap();
    navigation.navigate("Icon", { key });
  }, [navigation, key]);

  if (finding) {
    return (
      <>
        <FindView query={query} setQuery={setQuery} find={found.find} more={found.more} again={found.again} bot={p.title} me={me} onOpen={(hit) => openHit(hit.messageId)} onPickDay={() => setPicking(true)} />
        {daySheet}
      </>
    );
  }
  if (p.simpleMode) return <SimpleInfo key={key} project={p} navigation={navigation} />;
  const openAgent = (agent: AgentLine) => navigation.push("Agent", { key, laneId: agent.id, taskId: agent.taskId, title: agent.title });
  const agentRow = (agent: AgentLine) => <AgentLive key={agent.id} agent={agent} ran={runningFor(agent.startedAt, now.nowMs)} onPress={() => openAgent(agent)} />;

  const remove = async () => {
    setBusy("delete");
    const read = await readForDelete(session, p);
    setBusy(null);
    if (!read.ok) return Alert.alert(`Couldn't check ${p.title}`, errorWords(read.error));
    const blocked = deleteBlocked(read.value);
    if (blocked !== undefined) return Alert.alert(`Can't delete ${p.title} now`, blocked);
    // Erased, with the tickbox for its folder: the sheet with its name typed, as on the desktop.
    setTyping(deleteWords(p, read.value, everyoneIn(paired.hubName, slice?.people)));
  };

  // Back to Chats first, then the delete: its row then goes from a list on screen, never in the same commit as these
  // screens (the list's rows slide with a LayoutAnimation, which must not land on a screen's removal).
  const doDelete = (folderToo: boolean) => {
    setTyping(null);
    navigation.getParent()?.dispatch(StackActions.popToTop());
    void deleteProject(session, p, folderToo).then((r) => {
      if (!r.ok) return Alert.alert(`Couldn't delete ${p.title}`, errorWords(r.error));
      haptics.success();
    });
  };

  // Archived, it goes from the chats to Archived: back there first, as for a delete. Brought back, it stays here.
  const archive = () => {
    setBusy("archive");
    if (!archived) navigation.getParent()?.dispatch(StackActions.popToTop());
    void setArchived(session, p, !archived).then((r) => {
      setBusy(null);
      if (!r.ok) return Alert.alert(archived ? `Couldn't bring back ${p.title}` : `Couldn't archive ${p.title}`, errorWords(r.error));
      haptics.success();
    });
  };

  const editable = live && busy === null;

  const spinner = <ActivityIndicator color={t.secondary} />;
  return (
    <ScrollView
      style={{ backgroundColor: t.bg }}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={() => reload(true)} tintColor={t.secondary} />}
    >
      <Hero project={p} state={botState} stopped={stop?.line} glance={glance} days={days} onBot={editable ? editIcon : undefined} />

      {waits || merging.length > 0 || heldCount > 0 || attention.length > 0 ? (
        <ListSection header="Needs attention" plain>
          {stop !== undefined && canEnd && pending.length === 0 ? (
            <View style={styles.item}><OpenModels stop={stop} /></View>
          ) : waits ? (
            <ListRow
              title="Waiting for you"
              {...(pending.length > 1 ? { value: String(pending.length) } : {})}
              onPress={() => navigation.navigate(...returnToChat(key, pending[0] === undefined ? {} : { requestId: pending[0].requestId }))}
            />
          ) : null}
          {merging.map(({ repo, number, title }) => (
            <ListRow key={`${repo}#${String(number)}`} title={TO_MERGE} detail={title} onPress={() => navigation.navigate("Pr", { key, repo, number, title })} />
          ))}
          {heldCount > 0 ? memory : null}
          {attention.map(agentRow)}
        </ListSection>
      ) : null}
      {active.length > 0 ? (
        <ListSection header="Now" plain>
          {active.map(agentRow)}
        </ListSection>
      ) : null}
      {changes.length > 0 ? (
        <ListSection header="Shipping" plain>
          {changes.map((change) => (
            <ListRow
              key={`${change.repo}:${change.number}`}
              title={change.title}
              detail={repoText(change.repo, ` #${change.number}`)}
              onPress={() => navigation.navigate("Pr", { key, ...change })}
            />
          ))}
        </ListSection>
      ) : null}
      {landed.length > 0 ? (
        <ListSection header="Landed" plain>
          {landed.map((pr) => (
            <Landed key={`${pr.repo}:${String(pr.number)}`} pr={pr} when={listTime(pr.mergedAt ?? pr.updatedAt, now)} onPress={() => navigation.navigate("Pr", { key, repo: pr.repo, number: pr.number, title: pr.title })} />
          ))}
        </ListSection>
      ) : null}
      {agentsListed({ idle: idle.length, finished: finished.length, messages, agents: v?.agents?.length, reading: info.reading }) ? (
        <ListSection header="Agents" plain>
          {v?.agents === undefined && info.reading ? spinner : null}
          {idle.length > 0 ? <ListRow title={`${idle.length} idle`} onPress={() => navigation.push("AgentGroup", { key, group: "Idle", agents: idle })} /> : null}
          {finished.length > 0 ? <ListRow title={`${finished.length} finished`} onPress={() => navigation.push("AgentGroup", { key, group: "Finished", agents: finished })} /> : null}
          {v?.agents?.length === 0 ? <ListRow title="Nothing running" /> : null}
          {messages > 0 ? <ListRow title="Agent messages" value={countValue(messages)} onPress={() => navigation.navigate("Dms", { key })} /> : null}
        </ListSection>
      ) : null}

      {list.items.length === 0 ? null : (
        <ListSection header="To-do" plain {...(list.summary === undefined ? {} : { footer: list.more > 0 ? `${list.summary}, ${String(list.more)} more in the desktop app` : list.summary })}>
          {list.items.map((item) => (
            <ChecklistRow key={item.id} item={item} />
          ))}
        </ListSection>
      )}


      <Problem text={v?.error === undefined ? undefined : `Not everything was read: ${errorWords(v.error)}`} />

      <ListSection header="Bot" plain>
        {p.repos?.length === 0 ? null : <ListRow title="Who merges" value={mergesOf(p) === "people" ? "You" : "fleetd"} {...(live ? { onPress: () => navigation.navigate("WhoMerges", { key }) } : {})} />}
        {heldCount === 0 ? memory : null}
        {/* Its agents' screens: the live ones' pictures, the finished and ended ones (ScreenList.tsx); none is in the chat. */}
        <ListRow title="Screens" onPress={() => navigation.navigate("ScreenList", { key })} />
        {showArtifacts ? <ListRow title="Artifacts" onPress={() => navigation.navigate("Artifacts", { key })} /> : null}
      </ListSection>

      {/* Archive and Delete, quiet at the foot: Archive is undone from Archived; Delete asks in its own sheet first. */}
      <View style={styles.foot}>
        <FootLink label={archived ? "Unarchive Bot" : "Archive Bot"} color={t.link} busy={busy === "archive"} {...(busy === null && live ? { onPress: archive } : {})} />
        <FootLink label="Delete Bot" color={t.danger} busy={busy === "delete"} {...(busy === null && live && !locked ? { onPress: () => void remove() } : {})} />
      </View>
      {locked ? <Text style={[type.footnote, styles.footNote, { color: t.secondary }]}>{BOT_ADMIN_ONLY}</Text> : null}
      <TypedDelete words={typing} name={p.title} onCancel={() => setTyping(null)} onDelete={doDelete} />
      {daySheet}
    </ScrollView>
  );
}

/** The bar's filter menu: From, Date and what it holds, each ticked while on; picked again, it goes off. */
const filterMenu = (q: FindQuery, set: (q: FindQuery) => void, bot: string, others: readonly { personId: string; name: string }[], pickDay: () => void, on: boolean): NativeStackHeaderItem => {
  const sameFrom = (a: FindFrom | undefined, b: FindFrom): boolean => a?.t === b.t && (a.t !== "person" || (b.t === "person" && a.person.personId === b.person.personId));
  const from = (label: string, f: FindFrom) => ({ type: "action" as const, label, state: sameFrom(q.from, f) ? ("on" as const) : ("off" as const), onPress: () => set({ ...q, from: sameFrom(q.from, f) ? undefined : f }) });
  const when = (w: Exclude<FindWhen["t"], "day">) => ({ type: "action" as const, label: WHEN_WORDS[w], state: q.when?.t === w ? ("on" as const) : ("off" as const), onPress: () => set({ ...q, when: q.when?.t === w ? undefined : { t: w } }) });
  return {
    type: "menu",
    label: "Filters",
    icon: { type: "sfSymbol", name: on ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle" },
    accessibilityLabel: on ? "Filters, on" : "Filters",
    menu: {
      items: [
        {
          type: "submenu",
          label: "From",
          icon: { type: "sfSymbol", name: "person" },
          items: [from("You", { t: "me" }), ...others.map((person) => from(person.name, { t: "person", person })), from(bot, { t: "lead" }), from("Agents", { t: "agents" })],
        },
        {
          type: "submenu",
          label: "Date",
          icon: { type: "sfSymbol", name: "calendar" },
          items: [
            when("today"),
            when("yesterday"),
            when("week"),
            when("month"),
            when("year"),
            { type: "action", label: "Pick a Day…", state: q.when?.t === "day" ? "on" : "off", onPress: pickDay },
          ],
        },
        {
          type: "submenu",
          label: "Contains",
          inline: true,
          items: HAS_ORDER.map((h) => ({ type: "action" as const, label: HAS_WORDS[h] ?? h, state: q.has.includes(h) ? ("on" as const) : ("off" as const), onPress: () => set(toggleHas(q, h)) })),
        },
        ...(on ? [{ type: "action" as const, label: "Clear Filters", destructive: true, onPress: () => set({ ...NO_QUERY, words: q.words }) }] : []),
      ],
    },
  };
};

/** A quiet link at the page's foot (Archive Bot, Delete Bot): dimmed while it can't be pressed, a spinner while it goes. */
function FootLink({ label, color, busy, onPress }: { label: string; color: string; busy: boolean; onPress?: () => void }) {
  const t = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled: onPress === undefined, busy }} disabled={onPress === undefined} onPress={onPress} hitSlop={8} style={({ pressed }) => [styles.footLink, pressed && styles.pressed]}>
      <Text style={[type.subhead, { color: onPress === undefined ? t.tertiary : color }]}>{label}</Text>
      {busy ? <ActivityIndicator size="small" color={t.secondary} /> : null}
    </Pressable>
  );
}

const ChecklistRow = memo(function ChecklistRow({ item }: { item: TodoItem }) {
  const t = useTheme();
  const done = item.state === "done";
  return (
    <View style={styles.item}>
      <Icon name={done ? "check" : "unchecked"} size={20} color={t.tertiary} />
      <Text style={[type.body, styles.fill, { color: done ? t.secondary : t.label }]}>{item.text}</Text>
      {item.state === "doing" ? <Text style={[type.footnote, { color: t.quiet }]}>In progress</Text> : null}
    </View>
  );
});

const styles = StyleSheet.create({
  fill: { flex: 1 },
  loading: { marginTop: 64 },
  history: { paddingTop: space.md, paddingHorizontal: space.lg, paddingBottom: space.xxl },
  pressed: { opacity: 0.6 },
  // In the To-do's plain section: flush with its label, as its rows are.
  item: { flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: 11, minHeight: 44 },
  foot: { flexDirection: "row", flexWrap: "wrap", columnGap: space.xl, rowGap: space.md, marginHorizontal: space.lg, marginTop: space.xxl },
  footLink: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 32 },
  footNote: { marginHorizontal: space.lg, marginTop: space.xs },
});
