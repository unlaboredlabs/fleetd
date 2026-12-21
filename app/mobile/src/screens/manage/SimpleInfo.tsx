import { useEffect } from "react";
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { readWaiting, requestsForMe, upcoming, waitingKey, type ProjectSummary } from "../../desktop";
import { useHub, type ChatInfoProps } from "../../hubContext";
import { keyOf, refOf } from "../../projectKey";
import { chatScreens } from "../../screen";
import { space, TOUCH, type, useTheme } from "../../theme";
import { Button } from "../../ui/Button";
import { DismissAsk } from "../../ui/DismissAsk";
import { Icon } from "../../ui/Icon";
import { artifactsShown } from "../artifacts/model";
import { useNow } from "../time";
import { useRead } from "./parts";
import { returnToChat } from "./returnToChat";

export function SimpleInfo({ project, navigation }: { project: ProjectSummary; navigation: ChatInfoProps<"Info">["navigation"] }) {
  const theme = useTheme();
  const { fontScale, width } = useWindowDimensions();
  const { session, state } = useHub();
  const now = useNow();
  const key = keyOf(project);
  const projectRef = refOf(key);
  const live = state.hub.phase === "live";
  const ready = live && !state.sends[key]?.some((send) => send.state.t === "sending");
  const chat = state.chatStates[key];
  const messages = state.chats[key]?.messages ?? state.latest[key] ?? [];
  const version = waitingKey(chat, messages);
  const waiting = useRead(async () => ({ version, messages: await readWaiting(projectRef, (input) => session.call("chat_history", input)) }), [session, key, version, live]);
  const board = useRead(() => session.call("orders_board", { projectRef }), [session, key, live]);
  const schedules = useRead(() => session.call("automation_list", { projectRef }), [session, key, live]);
  const { reload: refreshOrders } = board;
  const { reload: refreshSchedules } = schedules;
  useEffect(() => {
    if (live) void session.readScreens(key);
  }, [session, key, live]);
  useEffect(() => session.onEvent((event) => {
    if (event.projectId !== project.projectId || event.machineId !== project.machineId) return;
    if (event.type.startsWith("workstream.")) refreshOrders();
    if (event.type.startsWith("automation.")) refreshSchedules();
  }), [session, project.projectId, project.machineId, refreshOrders, refreshSchedules]);
  const orders = board.value?.ok ? board.value.output.orders.filter((order) => order.state === "open") : [];
  const scheduled = upcoming(schedules.value?.ok ? schedules.value.output.automations : [], now.nowMs);
  const current = waiting.value?.version === version ? waiting.value.messages : undefined;
  const requests = requestsForMe(chat, messages, state.me, state.meRole === "owner" || state.meRole === "admin", current);
  const screens = state.screens[key];
  const takeovers = chatScreens(screens);
  const open = (messageId: string) => navigation.navigate(...returnToChat(key, { messageId }));
  const heading = [type.headline, { color: theme.label }];
  const text = [type.body, { color: theme.label }];
  const quiet = [type.subhead, { color: theme.secondary }];
  const count = requests.length + takeovers.length;
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" style={{ backgroundColor: theme.bg }} contentContainerStyle={styles.page}
      refreshControl={<RefreshControl refreshing={board.reading || schedules.reading} onRefresh={() => { waiting.reload(); board.reload(); schedules.reload(); void session.readScreens(key); }} />}>
      {!current && !waiting.reading ? <Text style={quiet}>Some requests couldn’t load. Check the chat.</Text> : null}
      {count > 0 ? (
        <View style={styles.group}>
          <View style={styles.status}>
            <View style={[styles.dot, { backgroundColor: theme.warning }]} />
            <Text accessibilityRole="header" style={heading}>Needs you{count > 1 ? ` (${count})` : ""}</Text>
          </View>
          {requests.map((request) => (
            <View key={`${request.id}:${request.part}`} style={styles.request}>
              <Text style={[type.title3, { color: theme.label }]}>{request.title}</Text>
              {request.context ? <Text style={quiet}>{request.context}</Text> : null}
              <View style={styles.options}>
                {request.options?.length ? request.options.map((option, index) => (
                  <Pressable key={index} accessibilityRole="button" accessibilityState={{ disabled: !ready }} disabled={!ready}
                    style={({ pressed }) => [styles.choice, { backgroundColor: theme.accentSoft, opacity: pressed || !ready ? 0.55 : 1 }]}
                    onPress={() => {
                      session.send(key, option, { replyTo: { messageId: request.id, part: request.part ?? 0 } });
                      navigation.goBack();
                    }}>
                    <Text style={[type.subhead, styles.label, { color: theme.accent }]}>{option}</Text>
                  </Pressable>
                )) : <Button kind="plain" label={request.action} onPress={() => open(request.id)} />}
                {request.options?.length ? <DismissAsk chatKey={key} messageId={request.id} part={request.part ?? 0} disabled={!ready} onDismiss={waiting.reload} /> : null}
              </View>
            </View>
          ))}
          {takeovers.map(({ id }) => (
            <Pressable key={id} accessibilityRole="button" onPress={() => navigation.navigate("Screen", { key, sessionId: id })}>
              <Text style={text}>{screens?.find((screen) => screen.sessionId === id)?.takeoverReason ?? "A screen needs your help"}</Text>
              <Text style={[type.body, { color: theme.link }]}>Open screen</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {orders.length ? (
        <View style={styles.group}>
          <Text accessibilityRole="header" style={heading}>In progress</Text>
          {orders.map((order) => (
            <View style={styles.status} key={order.workstreamId}>
              <Icon name="unchecked" size={15} color={theme.success} />
              <Text style={[text, styles.wrap]}>{order.title}</Text>
            </View>
          ))}
        </View>
      ) : null}
      {scheduled.length ? (
        <View style={styles.group}>
          <Text accessibilityRole="header" style={heading}>Coming up</Text>
          {scheduled.map(({ entry, day, time, repeats }) => (
            <View style={width / fontScale < 320 ? styles.stacked : styles.scheduled} key={entry.automationId}>
              <View style={styles.when}><Text style={text}>{time}</Text><Text style={quiet}>{day}</Text></View>
              <View style={styles.wrap}><Text style={text}>{entry.name}</Text>{repeats ? <Text style={quiet}>Repeats</Text> : null}</View>
            </View>
          ))}
        </View>
      ) : null}
      {board.value?.ok === false || schedules.value?.ok === false ? <Text style={quiet}>Some tasks couldn’t load.</Text> : null}
      {current && board.value?.ok && schedules.value?.ok && !count && !orders.length && !scheduled.length ? <Text style={quiet}>Nothing pending. Ask {project.title} to set a reminder in chat.</Text> : null}
      <View style={styles.options}>
        <Button kind="plain" label="Memory" onPress={() => navigation.navigate("Memory", { key })} />
        {artifactsShown(state.hub) ? <Button kind="plain" label="Files and reports" onPress={() => navigation.navigate("Artifacts", { key })} /> : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: space.xl, gap: space.xxl },
  group: { gap: space.lg },
  status: { flexDirection: "row", alignItems: "center", gap: space.md },
  dot: { width: 8, height: 8, borderRadius: 4 },
  request: { gap: space.sm },
  choice: { maxWidth: "100%", minHeight: TOUCH, justifyContent: "center", paddingHorizontal: space.lg, paddingVertical: space.sm, borderRadius: TOUCH / 2 },
  label: { fontWeight: "600", textAlign: "center" },
  options: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  scheduled: { flexDirection: "row", gap: space.md },
  stacked: { gap: space.xs },
  when: { minWidth: "32%" },
  wrap: { flexShrink: 1 },
});
