import { ArrowUpRight, Circle, CircleDashed, CirclePause, FileText, Pin, Repeat2, Settings } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { agentsLine, nothingPending, readWaiting, requestsForMe, upcoming, waitingKey, workList, yoursToMerge, type Work } from "../../../shared/simplePanel";
import { QUESTIONS_DISMISS } from "../../../shared/chatUnseen";
import { stoppedOf } from "../../../shared/chatActivity";
import { TO_MERGE } from "../../../shared/rowLine";
import type { BrowserSession } from "../../../shared/contracts";
import { useData, useDataLayer, useToolQuery } from "../../src/data/react";
import { mineOf } from "../../src/data/chat";
import { projectKey } from "../../src/data/store";
import { Button, onPhone } from "../../ui";
import { useEndsStop, useHubRole } from "../admin/role";
import { quoteOf } from "../chat/bubbles";
import { DismissAsk } from "../chat/blocks/Ask";
import { ConnectAction } from "../chat/blocks/ConnectAction";
import { goToMessage, usePins } from "../chat/pins/pins";
import { OpenModels } from "../chat/ConnectModel";
import { useTakeOver } from "../chat/ScreenCard";
import { chatScreens } from "../chat/screenRows";
import { useNow } from "../live/clock";
import { agentNow, selectStrip } from "../live/strip";
import { useSessions } from "../sessions/hub";
import { navigate } from "../shell/navigation";
import { usePanelHandle } from "../shell/panel";
import { listView, panelRoute, type ProjectKey } from "../shell/routes";
import styles from "./simple.module.css";

/** A screen whose bot waits for the person in it: why, and Take over, as its card in the chat says it. */
function Takeover({ project, sessionId, screens }: { project: ProjectKey; sessionId: string; screens: readonly BrowserSession[] }) {
  const row = screens.find((screen) => screen.sessionId === sessionId);
  const take = useTakeOver(useSessions(project).find((screen) => screen.id === sessionId));
  return (
    <div className={styles.request}>
      <span>{row?.takeoverReason ?? row?.asked?.reason ?? "A screen needs your help"}</span>
      {row?.state === "live" ? (
        <Button variant="primary" disabled={take.busy} onClick={take.run}>Take over</Button>
      ) : (
        <Button variant="link" onClick={() => navigate(panelRoute(project, { tab: "sessions", session: sessionId }))}>Open screen <ArrowUpRight /></Button>
      )}
    </div>
  );
}

/** A job at work, and what its agents do now, from the moment one is started. */
function Working({ project, item }: { project: ProjectKey; item: Work }) {
  const strip = useData(selectStrip(project));
  const skew = useData((store) => store.live.skewMs ?? 0);
  const on = strip?.lanes.filter((agent) => item.lanes.some((lane) => lane.laneId === agent.laneId)) ?? [];
  const now = useNow(on.length > 0, 5_000) + skew;
  const line = agentsLine(on.map((agent) => agentNow(agent, now)));
  return (
    <div className={styles.row} data-work="working">
      <CircleDashed />
      <span>{item.text}{line === undefined ? null : <small>{line}</small>}</span>
    </div>
  );
}

export function SimplePanel({ project, files }: { project: ProjectKey; files: boolean }) {
  const key = projectKey(project);
  const panel = usePanelHandle();
  const { chat, call } = useDataLayer();
  const live = useData((store) => store.fresh);
  const ready = useData((store) => !mineOf(store.chatSends[key], store.me).some((send) => send.state.t === "sending"));
  const state = useData((store) => store.chatStates[key]);
  const messages = useData((store) => store.chats[key]?.messages);
  const dismisses = useData((store) => store.features.includes(QUESTIONS_DISMISS));
  const screensOn = useData((store) => store.features.includes("browser_sessions"));
  const name = useData((store) => store.projects[key]?.title);
  const { me, administers, pending } = useHubRole();
  const projectRef = { machineId: project.machineId, projectId: project.projectId };
  const waiting = useQuery({
    queryKey: ["waiting", key, waitingKey(state, messages ?? [])],
    queryFn: async () => (await readWaiting(projectRef, (input) => call("chat_history", input))) ?? null,
    enabled: live,
    gcTime: 0,
  });
  const board = useToolQuery("orders_board", { projectRef });
  const scheduled = useToolQuery("automation_list", { projectRef });
  const checklist = useToolQuery("checklist_get", { projectRef });
  const sessions = useToolQuery("browser_sessions", { projectRef }, { enabled: screensOn });
  const merging = (state?.toMerge ?? 0) > 0;
  const changes = useToolQuery("pr_list", { projectRef }, { enabled: live && merging });
  const merges = merging ? yoursToMerge(changes.data?.prs) : [];
  const screens = sessions.data?.sessions ?? [];
  const pins = usePins(project);
  const work = workList(board.data?.orders.filter((order) => order.state === "open") ?? [], checklist.data?.items);
  const stopped = stoppedOf(state);
  const canEnd = useEndsStop(stopped);
  const upcomingTasks = upcoming(scheduled.data?.automations ?? [], useNow(true, 60_000));
  const requests = requestsForMe(state, messages ?? [], me?.personId, administers, waiting.data ?? undefined);
  const takeovers = chatScreens(screens);
  const count = requests.length + takeovers.length + merges.length;
  const failed = waiting.isError || waiting.data === null || (screensOn && sessions.isError) || (merging && changes.isError);
  const loaded = live && waiting.data && (!screensOn || sessions.data) && !merging && !pending;
  return (
    <div className={styles.page} data-simple="">
      <Button className={styles.settings} variant="quiet" iconOnly aria-label="Bot settings" onClick={() => navigate({ id: "settings", tab: "projects", for: key })}><Settings /></Button>
      {failed ? <p role="alert">Some requests couldn’t load. Check the chat.</p> : null}
      {stopped ? (
        <section aria-live="polite" className={styles.needs}>
          <h2><span className={styles.dot} />Stopped</h2>
          <div className={styles.request}>
            <span>{stopped.line}</span>
            {canEnd ? <OpenModels /> : null}
          </div>
        </section>
      ) : null}
      {count ? (
        <section aria-live="polite" className={styles.needs}>
          <h2><span className={styles.dot} />Needs you{count > 1 ? ` (${String(count)})` : ""}</h2>
          {takeovers.map(({ id }) => <Takeover key={id} project={project} sessionId={id} screens={screens} />)}
          {requests.map((request) => {
            const off = !live || !ready || pending;
            const dismiss = <DismissAsk input={{ projectRef, messageId: request.id, part: request.part ?? 0 }} disabled={off} onDismiss={() => void waiting.refetch()} />;
            return (
              <div className={styles.request} key={`${request.id}:${String(request.part)}`}>
                <span>{request.title}</span>
                {request.context ? <small>{request.context}</small> : null}
                {request.connect ? (
                  <ConnectAction ask={request.connect} disabled={off} className={styles.choices}>{dismiss}</ConnectAction>
                ) : request.options?.length ? (
                  <div className={styles.choices}>
                    {request.options.map((text, index) => (
                      <Button key={index} wrap variant="secondary" disabled={off} onClick={() => {
                        void chat.send(key, { text, replyTo: { messageId: request.id, part: request.part ?? 0 } });
                        if (onPhone()) panel?.toggle();
                      }}>{text}</Button>
                    ))}
                    {dismiss}
                  </div>
                ) : (
                  <div className={styles.choices}>
                    <Button variant="link" onClick={() => goToMessage(key, request.id, request.part === undefined ? undefined : {
                      id: request.id, part: request.part, quote: quoteOf(request.quote ?? request.title),
                    })}>{request.action} <ArrowUpRight /></Button>
                    {request.part !== undefined && dismisses ? dismiss : null}
                  </div>
                )}
              </div>
            );
          })}
          {merges.map(({ repo, number, title }) => (
            <div className={styles.request} key={`${repo}#${String(number)}`}>
              <span>{TO_MERGE}</span>
              <small>{title}</small>
              <div className={styles.choices}>
                <Button variant="link" onClick={() => navigate(panelRoute(project, { tab: "prs", pr: { repo, number } }))}>Open change <ArrowUpRight /></Button>
              </div>
            </div>
          ))}
        </section>
      ) : null}
      {work.working.length > 0 ? (
        <section>
          <h2>{stopped ? "Paused" : "In progress"}</h2>
          {work.working.map((item) => stopped
            ? <div key={item.id} className={styles.row} data-work="paused"><CirclePause /><span>{item.text}</span></div>
            : <Working key={item.id} project={project} item={item} />)}
        </section>
      ) : null}
      {work.todo.length > 0 ? (
        <section>
          <h2>To do</h2>
          {work.todo.map((item) => <div key={item.id} className={styles.row} data-work="todo"><Circle /><span>{item.text}</span></div>)}
        </section>
      ) : null}
      {upcomingTasks.length > 0 ? (
        <section>
          <h2>Coming up</h2>
          {upcomingTasks.map(({ entry, day, time, zone, repeats }) => (
            <details key={entry.automationId}>
              <summary className={styles.scheduled}>
                <span>{time}{zone ? <small>{zone}</small> : null}<small>{day}</small></span>
                <span>{entry.name}{repeats ? <Repeat2 aria-label="Repeats" /> : null}</span>
              </summary>
              <div className={styles.detail}>
                {/* The bot's own prompt is its note to itself, not the reminder's words: only a person's is shown. */}
                {entry.prompt !== entry.name && !entry.createdBy.startsWith("lead:") ? <p>{entry.prompt}</p> : null}
                <Button variant="link" onClick={() => navigate({ id: "settings", tab: "automations", for: key })}>Manage schedule</Button>
              </div>
            </details>
          ))}
        </section>
      ) : null}
      {board.isError || scheduled.isError || checklist.isError ? <p role="alert">Some tasks couldn’t load.</p> : null}
      {loaded && !stopped && !count && !work.working.length && !work.todo.length && !upcomingTasks.length && board.data && scheduled.data && checklist.data ? (
        <section><h2>Nothing pending</h2><p>{nothingPending(name ?? "the bot")}</p></section>
      ) : null}
      {files || pins.length ? (
        <section>
          <h2>Saved</h2>
          {files ? <Button variant="quiet" icon={<FileText />} onClick={() => navigate(panelRoute(project, listView("artifacts")))}>Files and reports</Button> : null}
          {pins.length ? <Button variant="quiet" icon={<Pin />} onClick={() => navigate(panelRoute(project, listView("pinned")))}>Pinned messages</Button> : null}
        </section>
      ) : null}
    </div>
  );
}
