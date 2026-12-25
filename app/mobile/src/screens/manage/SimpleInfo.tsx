import { useEffect, useMemo, useRef } from "react";
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { nothingPending, openTodos, readWaiting, requestsForMe, upcoming, waitingKey, type AgentRow, type ProjectSummary } from "../../desktop";
import { shallowEqual, useHubSelect, useSession, type ChatInfoProps } from "../../hubContext";
import { keyOf, refOf } from "../../projectKey";
import { chatScreens } from "../../screen";
import { space, TOUCH, type, useTheme } from "../../theme";
import { Button } from "../../ui/Button";
import { ConnectButton } from "../../ui/ConnectButton";
import { DismissAsk } from "../../ui/DismissAsk";
import { Icon } from "../../ui/Icon";
import { orderNow } from "../agent/model";
import { artifactsShown } from "../artifacts/model";
import { useNow } from "../time";
import { invalidateAutomations, peekAutomations, readAutomations } from "./api";
import { useRead } from "./parts";
import { returnToChat } from "./returnToChat";

const NO_AGENTS: readonly AgentRow[] = [];

export function SimpleInfo({ project, navigation }: { project: ProjectSummary; navigation: ChatInfoProps<"Info">["navigation"] }) {
  const theme = useTheme();
  const { fontScale, width } = useWindowDimensions();
  const session = useSession();
  const now = useNow();
  const key = keyOf(project);
  const projectRef = useMemo(() => refOf(key), [key]);
  const slice = useHubSelect(
    (s) => ({
      hub: s.hub,
      sends: s.sends[key],
      chat: s.chatStates[key],
      chatMessages: s.chats[key]?.messages,
      latest: s.latest[key],
      allOrders: s.orders,
      me: s.me,
      meRole: s.meRole,
      screens: s.screens[key],
    }),
    shallowEqual,
  );
  const hub = slice?.hub ?? ({ phase: "unpaired" } as const);
  const sends = slice?.sends;
  const chat = slice?.chat;
  const chatMessages = slice?.chatMessages;
  const latest = slice?.latest;
  const allOrders = slice?.allOrders ?? [];
  const me = slice?.me;
  const meRole = slice?.meRole;
  const screens = slice?.screens;
  const live = hub.phase === "live";
  const ready = live && !sends?.some((send) => send.state.t === "sending");
  const messages = chatMessages ?? latest ?? [];
  const version = waitingKey(chat, messages);
  const waiting = useRead(async () => ({ version, messages: await readWaiting(projectRef, (input) => session.call("chat_history", input)) }), [session, key, version, live]);
  const schedules = useRead(
    () => readAutomations(session, projectRef),
    [session, key, live],
    () => peekAutomations(session, projectRef),
  );
  const { reload: refreshSchedules } = schedules;
  const checklist = useRead(() => session.call("checklist_get", { projectRef }), [session, key, live]);
  const { reload: refreshChecklist } = checklist;
  useEffect(() => {
    if (live) void session.readScreens(key);
  }, [session, key, live]);
  useEffect(
    () =>
      session.onEvent((event) => {
        if (event.projectId !== project.projectId || event.machineId !== project.machineId) return;
        if (event.type.startsWith("automation.")) {
          invalidateAutomations(session, projectRef);
          refreshSchedules();
        }
        if (event.type === "checklist.changed") refreshChecklist();
      }),
    [session, project.projectId, project.machineId, projectRef, refreshSchedules, refreshChecklist],
  );
  // Reuse store.orders (live-synced via workstream.* events) instead of issuing a redundant orders_board RPC.
  const orders = useMemo(() => allOrders.filter((order) => keyOf(order.projectRef) === key && order.state === "open"), [allOrders, key]);
  // What each order's agents do now: read again, a beat apart at most, as one of them starts, moves on or ends.
  const agents = useRead(() => session.call("agents_list", { projectRef }), [session, key, live]);
  const { reload: refreshAgents } = agents;
  const rows = agents.value?.ok ? agents.value.output.agents : NO_AGENTS;
  const threads = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    threads.current = new Set(rows.flatMap((row) => (row.threadRef === undefined ? [] : [row.threadRef.threadId])));
  }, [rows]);
  useEffect(() => {
    let due: ReturnType<typeof setTimeout> | undefined;
    const off = session.onEvent((event) => {
      if (due !== undefined || !(event.type.startsWith("task.") || (event.threadId !== undefined && threads.current.has(event.threadId)))) return;
      due = setTimeout(() => {
        due = undefined;
        refreshAgents();
      }, 1000);
    });
    return () => {
      off();
      clearTimeout(due);
    };
  }, [session, refreshAgents]);
  const scheduled = useMemo(() => upcoming(schedules.value?.ok ? schedules.value.output.automations : [], now.nowMs), [schedules.value, now.nowMs]);
  const todos = useMemo(() => openTodos(checklist.value?.ok ? checklist.value.output.items : []), [checklist.value]);
  const current = waiting.value?.version === version ? waiting.value.messages : undefined;
  const requests = useMemo(() => requestsForMe(chat, messages, me, meRole === "owner" || meRole === "admin", current), [chat, messages, me, meRole, current]);
  const takeovers = useMemo(() => chatScreens(screens), [screens]);
  const open = (messageId: string) => navigation.navigate(...returnToChat(key, { messageId }));
  const heading = [type.headline, { color: theme.label }];
  const text = [type.body, { color: theme.label }];
  const quiet = [type.subhead, { color: theme.secondary }];
  const count = requests.length + takeovers.length;
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" style={{ backgroundColor: theme.bg }} contentContainerStyle={styles.page}
      refreshControl={<RefreshControl refreshing={schedules.reading && schedules.value === undefined} onRefresh={() => { waiting.reload(); invalidateAutomations(session, projectRef); schedules.reload(); checklist.reload(); agents.reload(); void session.readScreens(key); }} />}>
      {!current && !waiting.reading ? <Text style={quiet}>Some requests couldn’t load. Check the chat.</Text> : null}
      {count > 0 ? (
        <View style={styles.group}>
          <View style={styles.status}>
            <View style={[styles.dot, { backgroundColor: theme.warning }]} />
            <Text accessibilityRole="header" style={heading}>Needs you{count > 1 ? ` (${count})` : ""}</Text>
          </View>
          {takeovers.map(({ id }) => {
            const screen = screens?.find((one) => one.sessionId === id);
            return (
              <View key={id} style={styles.request}>
                <Text style={[type.title3, { color: theme.label }]}>{screen?.takeoverReason ?? screen?.asked?.reason ?? "A screen needs your help"}</Text>
                <View style={styles.options}>
                  <Button label={screen?.state === "live" ? "Take over" : "Open screen"} size="small" onPress={() => navigation.navigate("Screen", { key, sessionId: id })} />
                </View>
              </View>
            );
          })}
          {requests.map((request) => (
            <View key={`${request.id}:${request.part}`} style={styles.request}>
              <Text style={[type.title3, { color: theme.label }]}>{request.title}</Text>
              {request.context ? <Text style={quiet}>{request.context}</Text> : null}
              <View style={styles.options}>
                {request.connect ? <ConnectButton service={request.connect} disabled={!ready} /> : request.options?.length ? request.options.map((option, index) => (
                  <Pressable key={index} accessibilityRole="button" accessibilityState={{ disabled: !ready }} disabled={!ready}
                    style={({ pressed }) => [styles.choice, { backgroundColor: theme.accentSoft, opacity: pressed || !ready ? 0.55 : 1 }]}
                    onPress={() => {
                      session.send(key, option, { replyTo: { messageId: request.id, part: request.part ?? 0 } });
                      navigation.goBack();
                    }}>
                    <Text style={[type.subhead, styles.label, { color: theme.accent }]}>{option}</Text>
                  </Pressable>
                )) : <Button kind="plain" label={request.action} onPress={() => open(request.id)} />}
                {request.connect || request.options?.length ? <DismissAsk chatKey={key} messageId={request.id} part={request.part ?? 0} disabled={!ready} onDismiss={waiting.reload} /> : null}
              </View>
            </View>
          ))}
        </View>
      ) : null}
      {orders.length ? (
        <View style={styles.group}>
          <Text accessibilityRole="header" style={heading}>In progress</Text>
          {orders.map((order) => {
            const doing = orderNow(order, rows, now.nowMs);
            return (
              <View style={styles.status} key={order.workstreamId}>
                <Icon name="unchecked" size={15} color={theme.success} />
                <View style={styles.wrap}>
                  <Text style={text}>{order.title}</Text>
                  {doing === undefined ? null : <Text style={quiet}>{doing}</Text>}
                </View>
              </View>
            );
          })}
        </View>
      ) : null}
      {todos.length ? (
        <View style={styles.group}>
          <Text accessibilityRole="header" style={heading}>To do</Text>
          {todos.map((item) => (
            <View style={styles.status} key={item.id}>
              <Icon name="unchecked" size={15} color={item.state === "doing" ? theme.success : theme.tertiary} />
              <Text style={[text, styles.wrap]}>{item.text}</Text>
              {item.state === "doing" ? <Text style={quiet}>In progress</Text> : null}
            </View>
          ))}
        </View>
      ) : null}
      {scheduled.length ? (
        <View style={styles.group}>
          <Text accessibilityRole="header" style={heading}>Coming up</Text>
          {scheduled.map(({ entry, day, time, zone, repeats }) => (
            <View style={width / fontScale < 320 ? styles.stacked : styles.scheduled} key={entry.automationId}>
              <View style={styles.when}><Text style={text}>{time}</Text>{zone ? <Text style={quiet}>{zone}</Text> : null}<Text style={quiet}>{day}</Text></View>
              <View style={styles.wrap}><Text style={text}>{entry.name}</Text>{repeats ? <Text style={quiet}>Repeats</Text> : null}</View>
            </View>
          ))}
        </View>
      ) : null}
      {schedules.value?.ok === false || checklist.value?.ok === false ? <Text style={quiet}>Some tasks couldn’t load.</Text> : null}
      {current && schedules.value?.ok && checklist.value?.ok && !count && !orders.length && !todos.length && !scheduled.length ? <Text style={quiet}>Nothing pending. {nothingPending(project.title)}</Text> : null}
      <View style={styles.options}>
        <Button kind="plain" label="Memory" onPress={() => navigation.navigate("Memory", { key })} />
        {artifactsShown(hub) ? <Button kind="plain" label="Files and reports" onPress={() => navigation.navigate("Artifacts", { key })} /> : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: space.xl, gap: space.xxl },
  group: { gap: space.lg },
  status: { flexDirection: "row", alignItems: "center", gap: space.md },
  dot: { width: 8, height: 8, borderRadius: 8 / 2 },
  request: { gap: space.sm },
  choice: { maxWidth: "100%", minHeight: TOUCH, justifyContent: "center", paddingHorizontal: space.lg, paddingVertical: space.sm, borderRadius: TOUCH / 2 },
  label: { fontWeight: "600", textAlign: "center" },
  options: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  scheduled: { flexDirection: "row", gap: space.md },
  stacked: { gap: space.xs },
  when: { minWidth: "32%" },
  wrap: { flexShrink: 1 },
});
