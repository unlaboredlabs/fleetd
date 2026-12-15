// One agent, or the lead, pushed from its bot's Info: the desktop's agent page on the phone. While it works: its model and state,
// what it does now, Watch when it has a screen open, Stop, a box to steer it, and its newest steps. Once it ends, the
// record the workspace kept: how it ended and how long it ran, its report, the files it changed, its commits, its
// screens' replays and its step log, read-only. Read again on its task's and thread's events and on focus.
// The lead has no task: its state and its thread's steps, with neither Stop nor a box to steer it.
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from "react-native";
import type { AgentRow, BrowserSession, HubError, Task, ThreadRef, WorkStep } from "../../desktop";
import { changeStat, changeTotals, computerWord, ranFor } from "../../desktop";
import { useHub, type ChatInfoProps } from "../../hubContext";
import { space, type, useTheme } from "../../theme";
import { Button } from "../../ui/Button";
import { haptics } from "../../ui/haptics";
import { ListRow, ListSection } from "../../ui/List";
import { Markdown } from "../../ui/Markdown";
import { FileBubble } from "../../ui/Media";
import { Names } from "../../ui/Names";
import { agentModel } from "../manage/model";
import { errorWords, FieldRow, Problem } from "../manage/parts";
import { readRow, readScreens, readSteps, readTask, steerAgent, stopAgent } from "./api";
import { agentHeadline, endedLine, fileRow, hasEnded, reportPieces, stepRow } from "./model";

const newId = (): string => `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

export function AgentStep({ route }: ChatInfoProps<"AgentStep">) {
  const theme = useTheme();
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={styles.text}>
      <Text style={[type.headline, { color: theme.label }]}>{route.params.title}</Text>
      <Text selectable style={[type.body, { color: theme.secondary }]}>{route.params.detail}</Text>
    </ScrollView>
  );
}

export function Agent({ route, navigation }: ChatInfoProps<"Agent">) {
  const t = useTheme();
  const nav = useNavigation<{ navigate: (screen: "Screen", params: { key: string; sessionId: string }) => void }>();
  const { state, session } = useHub();
  const { key, laneId } = route.params;
  const p = state.projects?.[key];
  const [row, setRow] = useState<AgentRow>();
  const [task, setTask] = useState<Task>();
  const [steps, setSteps] = useState<{ list: WorkStep[]; before?: string | undefined }>();
  const [screens, setScreens] = useState<BrowserSession[]>([]);
  const [error, setError] = useState<HubError | null>(null);
  const [stopping, setStopping] = useState(false);
  const taskId = row?.taskId ?? route.params.taskId;

  const reload = useCallback(async () => {
    if (p === undefined) return;
    const r = await readRow(session, p, laneId);
    if (!r.ok) return setError(r.error);
    setError(null);
    setRow(r.value);
    // A task's record and screens; the lead has no task, only its thread.
    const id = r.value?.taskId ?? route.params.taskId;
    let taskThread: ThreadRef | undefined;
    if (id !== undefined) {
      const [tr, sr] = await Promise.all([readTask(session, id), readScreens(session, p, id)]);
      if (tr.ok) setTask(tr.value);
      if (sr.ok) setScreens(sr.value);
      taskThread = tr.ok ? tr.value.threadRef : undefined;
    }
    const thread = taskThread ?? r.value?.threadRef;
    // No thread to read yet: no steps yet, rather than a spinner for good.
    if (thread === undefined) return setSteps((had) => had ?? { list: [] });
    const w = await readSteps(session, thread);
    // A read that failed says so above (Not read: …) and offers to read again where the steps would be.
    if (!w.ok) return setError(w.error);
    setSteps((had) => (had === undefined || had.list.length <= w.value.steps.length ? { list: w.value.steps, before: w.value.before } : had));
  }, [p, session, laneId, route.params.taskId]);

  // Its task's or thread's events read it again, a beat apart at most.
  const pending = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(
    () =>
      session.onEvent((e) => {
        const d = e.data as { taskId?: unknown } | undefined;
        const ours = (taskId !== undefined && d?.taskId === taskId) || (row?.threadRef !== undefined && e.threadId === row.threadRef.threadId);
        if (!ours || pending.current !== undefined) return;
        pending.current = setTimeout(() => {
          pending.current = undefined;
          void reload();
        }, 800);
      }),
    [session, taskId, row?.threadRef, reload],
  );
  useEffect(() => () => clearTimeout(pending.current), []);
  // The link back after a drop: read again, as what it missed meanwhile came as no event.
  const linkLive = state.hub.phase === "live";
  const wasLive = useRef(linkLive);
  useEffect(() => {
    if (linkLive && !wasLive.current) void reload();
    wasLive.current = linkLive;
  }, [linkLive, reload]);
  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload]),
  );

  const earlier = async () => {
    const thread = task?.threadRef ?? row?.threadRef;
    if (thread === undefined || steps?.before === undefined) return;
    const w = await readSteps(session, thread, steps.before);
    if (w.ok) setSteps({ list: [...w.value.steps, ...steps.list], before: w.value.before });
  };

  const stop = async () => {
    if (taskId === undefined || stopping) return;
    setStopping(true);
    const r = await stopAgent(session, taskId);
    setStopping(false);
    if (!r.ok) {
      haptics.warning();
      return setError(r.error);
    }
    haptics.success();
    setTask(r.value);
    void reload();
  };

  const ended = task !== undefined && endedLine(task) !== undefined ? task : undefined;
  const live = row !== undefined && !hasEnded(row) && ended === undefined;
  const title = row?.title ?? task?.title ?? route.params.title;
  const reviewer = task?.kind === "review" || row?.role === "reviewer" || row?.role === "qa";
  const model = agentModel(reviewer && (ended?.modelName || ended?.model) ? ended : row ?? task ?? {}, reviewer);
  const size = row?.size ?? task?.size;
  const elapsed = row?.status === "idle" && ended !== undefined ? ranFor(ended) : undefined;
  const line = agentHeadline(row, ended);
  const queueReason = row?.status === "queued" && ended === undefined && line !== "Queued" ? line : undefined;
  const watching = screens.find((s) => s.state === "live");
  const recorded = screens.filter((s) => s.state === "recorded");
  const files = ended?.result?.files ?? [];
  const totals = changeStat(changeTotals(files).additions, changeTotals(files).deletions);
  const commits = ended?.result?.commits ?? [];
  // Its last words are the report above: the log doesn't say them twice.
  const report = ended?.result?.tail.trim();
  const rows = (steps?.list ?? []).flatMap((s, i, all) => {
    const last = i === all.length - 1 && s.kind === "message" && s.role === "assistant" && report !== undefined && report.endsWith(s.text.trim().slice(-200));
    const r = last ? undefined : stepRow(s);
    return r === undefined ? [] : [r];
  });

  if (p === undefined) return null;
  return (
    <ScrollView style={{ backgroundColor: t.grouped }} contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: space.xxl }}>
      <View style={styles.head}>
        <Text style={[type.title3, { color: t.label }]} selectable>
          {title}
        </Text>
        {line === undefined ? null : <Text numberOfLines={1} style={[type.subhead, { color: t.quiet }]}>{queueReason === undefined ? line : "Queued"}</Text>}
        {model === "" ? null : <Text style={[type.footnote, { color: t.secondary }]}>{model}</Text>}
        {size === undefined ? null : <Text style={[type.footnote, { color: t.secondary }]}>{computerWord(size)}</Text>}
        {queueReason === undefined ? null : <Text style={[type.body, { color: t.secondary }]} selectable>{queueReason}</Text>}
      </View>
      {live ? (
        <>
          {watching === undefined ? null : <ListSection plain><ListRow title="Watch its screen" icon="eye" onPress={() => nav.navigate("Screen", { key, sessionId: watching.sessionId })} /></ListSection>}
          {taskId === undefined ? null : <Steer taskId={taskId} />}
          {taskId === undefined || row.role === "lead" ? null : (
            <View style={styles.stop}>
              <Button label={stopping ? "Stopping…" : "Stop"} kind="tinted" destructive busy={stopping} onPress={() => void stop()} />
            </View>
          )}
        </>
      ) : null}
      {ended === undefined ? null : (
        <>
          <ListSection header="Report" {...(elapsed === undefined ? {} : { footer: `Ran for ${elapsed}` })}>
            <View style={styles.text}>
              {ended.result === undefined || ended.result.tail.trim() === "" ? (
                <Text style={[type.body, { color: t.secondary }]}>It left no report.</Text>
              ) : (
                reportPieces(ended.result).map((piece, n) =>
                  piece.kind === "file" ? (
                    <FileBubble key={n} chatKey={key} attachmentId={piece.attachmentId} name={piece.name} mime={piece.mime} bytes={piece.bytes} mine={false} />
                  ) : (
                    <Markdown key={n} text={piece.text} ink={t.label} ground={t.cell} />
                  ),
                )
              )}
            </View>
          </ListSection>
          {files.length === 0 ? null : (
            <ListSection header={`Files Changed (${files.length})`} {...(totals === "" ? {} : { footer: `${totals} lines` })}>
              {files.map((f) => {
                const r = fileRow(f);
                return <ListRow key={f.path} title={r.title} detail={r.detail} value={r.value} />;
              })}
            </ListSection>
          )}
          {commits.length === 0 ? null : (
            <ListSection header="Commits">
              {commits.map((c) => (
                <ListRow key={c.sha} title={c.subject} detail={c.sha} />
              ))}
            </ListSection>
          )}
          {recorded.length === 0 ? null : (
            <ListSection header="Screens">
              {recorded.map((s) => (
                <ListRow key={s.sessionId} title={s.purpose} detail="Replay" icon="browser" onPress={() => nav.navigate("Screen", { key, sessionId: s.sessionId })} />
              ))}
            </ListSection>
          )}
        </>
      )}
      <Problem text={error === null ? undefined : `Not read: ${errorWords(error)}`} />
      <ListSection header="Steps" plain>
        {steps === undefined && error !== null ? (
          <ListRow title="Try Again" onPress={() => void reload()} chevron={false} />
        ) : steps === undefined ? (
          <View style={styles.text}>
            <ActivityIndicator />
          </View>
        ) : rows.length === 0 ? (
          <ListRow title="No steps yet" />
        ) : (
          [
            ...(steps.before === undefined ? [] : [<ListRow key="earlier" title="Earlier Steps" onPress={() => void earlier()} chevron={false} />]),
            ...rows.map((r) =>
              r.said ? (
                <View key={r.id} style={styles.prose}>
                  <Text style={[type.subhead, { color: t.secondary }]} numberOfLines={6} selectable>
                    <Names text={r.title} />
                  </Text>
                </View>
              ) : (
                <ListRow
                  key={r.id}
                  title={r.title}
                  detail={r.failure}
                  status
                  issue={r.failed ? "danger" : undefined}
                  {...(r.detail === undefined ? {} : { onPress: () => navigation.push("AgentStep", { title: r.title, detail: r.detail ?? "" }) })}
                />
              ),
            ),
          ]
        )}
      </ListSection>
    </ScrollView>
  );
}

/** A box to steer it: what it reads at its next step. */
function Steer({ taskId }: { taskId: string }) {
  const { session } = useHub();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string>();
  const send = async () => {
    const words = text.trim();
    if (words === "" || busy) return;
    setBusy(true);
    const r = await steerAgent(session, taskId, words, newId());
    setBusy(false);
    if (!r.ok) {
      haptics.warning();
      return setSaid(`Not sent: ${errorWords(r.error)}`);
    }
    haptics.success();
    setText("");
    setSaid("Sent. It reads this at its next step.");
  };
  return (
    <ListSection header="Steer This Agent" {...(said === undefined ? {} : { footer: said })}>
      <FieldRow
        value={text}
        onChangeText={setText}
        placeholder="Tell it something"
        multiline
        editable={!busy}
        returnKeyType="send"
        submitBehavior="submit"
        onSubmitEditing={() => void send()}
        accessibilityLabel="Steer this agent"
      />
      <ListRow title={busy ? "Sending…" : "Send"} {...(text.trim() === "" || busy ? {} : { onPress: () => void send() })} chevron={false} off={text.trim() === ""} />
    </ListSection>
  );
}

const styles = StyleSheet.create({
  head: { gap: 2, paddingHorizontal: space.lg + space.xs, paddingTop: space.md, paddingBottom: space.sm },
  text: { paddingHorizontal: space.lg, paddingVertical: 12, gap: space.sm },
  prose: { paddingVertical: space.md },
  stop: { paddingHorizontal: space.lg, marginTop: space.sm },
});
