// A simple bot's side panel: a narrow profile of the bot. Its face, moving with what it does now, and its name stand
// at the top, its settings and Close either side. Below, in the order they matter: why it stopped, what waits on you
// (a card each, answered here), what it has in progress with its live screens, its to-dos, what comes up by itself, and
// the ways to its files and its pinned messages. A group with nothing in it isn't there. What opens from it takes the
// page's place (ProjectPanel.tsx), at that view's own width (shell/panelWidth.ts).
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Circle, Clock, FileText, Pin, Repeat2, Settings, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { agentsLine, readWaiting, requestsForMe, upcoming, waitingKey, workList, yoursToMerge, type Work } from "../../../shared/simplePanel";
import { QUESTIONS_DISMISS } from "../../../shared/chatUnseen";
import { stoppedOf } from "../../../shared/chatActivity";
import { TO_MERGE } from "../../../shared/rowLine";
import type { BrowserSession } from "../../../shared/contracts";
import { useData, useDataLayer, useToolQuery } from "../../src/data/react";
import { mineOf } from "../../src/data/chat";
import { projectKey } from "../../src/data/store";
import { Button, cx, onPhone, StateGlyph, Tooltip } from "../../ui";
import { useEndsStop, useHubRole } from "../admin/role";
import { quoteOf } from "../chat/bubbles";
import { DismissAsk } from "../chat/blocks/Ask";
import { ConnectAction } from "../chat/blocks/ConnectAction";
import { goToMessage, usePins } from "../chat/pins/pins";
import { OpenModels } from "../chat/ConnectModel";
import { KindIcon, sessionRoute, useTakeOver } from "../chat/ScreenCard";
import { chatScreens } from "../chat/screenRows";
import { liveScreens, titleOf } from "../chat/screens";
import card from "../chat/screenCard.module.css";
import { useNow } from "../live/clock";
import { agentNow, selectStrip } from "../live/strip";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { useScreenFeed, useThumb } from "../sessions/feed";
import { useSessions } from "../sessions/hub";
import type { BrowserSession as Screen } from "../sessions/model";
import { navigate, useHref } from "../shell/navigation";
import { usePanelHandle } from "../shell/panel";
import { listView, panelRoute, type ProjectKey } from "../shell/routes";
import styles from "./simple.module.css";

/** A screen whose bot waits for the person in it: why, and Take over, as its card in the chat says it. */
function Takeover({ project, sessionId, screens }: { project: ProjectKey; sessionId: string; screens: readonly BrowserSession[] }) {
  const row = screens.find((screen) => screen.sessionId === sessionId);
  const take = useTakeOver(useSessions(project).find((screen) => screen.id === sessionId));
  return (
    <div className={styles.request}>
      <p>{row?.takeoverReason ?? row?.asked?.reason ?? "A screen needs your help"}</p>
      <div className={styles.choices}>
        {row?.state === "live" ? (
          <Button variant="primary" size="sm" disabled={take.busy} onClick={take.run}>Take over</Button>
        ) : (
          <Button variant="secondary" size="sm" onClick={() => navigate(panelRoute(project, { tab: "sessions", session: sessionId }))}>Open screen</Button>
        )}
      </div>
    </div>
  );
}

/** A job at work, and what its agents do now, from the moment one is started. */
function Working({ project, item, phase }: { project: ProjectKey; item: Work; phase: number }) {
  const strip = useData(selectStrip(project));
  const skew = useData((store) => store.live.skewMs ?? 0);
  const on = strip?.lanes.filter((agent) => item.lanes.some((lane) => lane.laneId === agent.laneId)) ?? [];
  const now = useNow(on.length > 0, 5_000) + skew;
  const line = agentsLine(on.map((agent) => agentNow(agent, now)));
  return (
    <li className={styles.row} data-work="working">
      <span className={styles.mark}><StateGlyph state="working" phase={phase} /></span>
      <span className={styles.words}>{item.text}{line === undefined ? null : <small>{line.replace(" · ", ", ")}</small>}</span>
    </li>
  );
}

/** A screen at work, live, that opens to watch. */
function LiveScreen({ screen, bot }: { screen: Screen; bot: string }) {
  const thumb = useThumb(screen.id);
  const href = useHref();
  return (
    <Tooltip content={screen.purpose}>
      <a className={cx(card.picture, styles.screen, (screen.kind === "ios" || screen.kind === "android") && card.phone, thumb === undefined && card.blank)} href={href(sessionRoute(screen))} aria-label={`Watch ${titleOf(screen, bot)}`}>
        {thumb === undefined ? <KindIcon kind={screen.kind} /> : <img src={thumb} alt="" draggable={false} />}
      </a>
    </Tooltip>
  );
}

/** One group: a quiet label over what it holds. `needs`: it waits on the person, said with a dot. */
function Group({ title, needs = false, count, children }: { title: string; needs?: boolean; count?: number; children: ReactNode }) {
  return (
    <section aria-live={needs ? "polite" : undefined}>
      <h3>{needs ? <span className={styles.dot} /> : null}{title}{count === undefined ? null : <span className={styles.count}>{count}</span>}</h3>
      {children}
    </section>
  );
}

/** A row that opens one of its two lists in the page's place. */
function Opens({ icon, title, onOpen }: { icon: ReactNode; title: string; onOpen: () => void }) {
  return (
    <li>
      <button type="button" className={styles.row} onClick={onOpen}>
        <span className={styles.mark}>{icon}</span>
        <span className={styles.words}>{title}</span>
        <ChevronRight aria-hidden className={styles.more} />
      </button>
    </li>
  );
}

/** How long the groups wait for all of the page's first read before they show what there is. */
const FIRST_READ_MAX_MS = 3_000;

/** Whether the page's first read is in, so its groups come at once, each in its place, not one pushing the next down. */
function useRead(read: boolean): boolean {
  const [shown, setShown] = useState(false);
  if (read && !shown) setShown(true);
  useEffect(() => {
    if (shown) return;
    const timer = setTimeout(() => setShown(true), FIRST_READ_MAX_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  return shown || read;
}

/** Whether a read has its answer, and nothing has happened since that is still to be read. */
export const current = (ask: { data: unknown; isError: boolean; isStale: boolean }): boolean => ask.isError || (ask.data !== undefined && !ask.isStale);

/** `files`: whether it has any, undefined until that is known: the two ways at the foot wait for it, as its row is the upper one. */
export function SimplePanel({ project, files }: { project: ProjectKey; files: boolean | undefined }) {
  const key = projectKey(project);
  const panel = usePanelHandle();
  const { chat, call } = useDataLayer();
  const live = useData((store) => store.fresh);
  const ready = useData((store) => !mineOf(store.chatSends[key], store.me).some((send) => send.state.t === "sending"));
  const state = useData((store) => store.chatStates[key]);
  const messages = useData((store) => store.chats[key]?.messages);
  const dismisses = useData((store) => store.features.includes(QUESTIONS_DISMISS));
  const screensOn = useData((store) => store.features.includes("browser_sessions"));
  const bot = useData((store) => store.projects[key]);
  const { me, administers, pending } = useHubRole();
  const projectRef = { machineId: project.machineId, projectId: project.projectId };
  const waiting = useQuery({
    queryKey: ["waiting", key, waitingKey(state, messages ?? [])],
    queryFn: async () => (await readWaiting(projectRef, (input) => call("chat_history", input))) ?? null,
    enabled: live,
    // Kept as it was for the way back from a file or a change, and read again.
    refetchOnMount: "always",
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
  const watch = liveScreens(useSessions(project)).filter((x) => x.phone !== true && x.openedBy === undefined && !takeovers.some(({ id }) => id === x.id));
  useScreenFeed(watch.length > 0);
  const count = requests.length + takeovers.length + merges.length;
  const failed = waiting.isError || waiting.data === null || (screensOn && sessions.isError) || (merging && changes.isError);
  const off = !live || !ready || pending;
  const done = (ask: { data: unknown; isError: boolean }) => ask.data !== undefined || ask.isError;
  const asks = [waiting, board, scheduled, checklist, ...(screensOn ? [sessions] : []), ...(merging ? [changes] : [])];
  const read = useRead(live && !pending && asks.every(done));
  // What the page kept from before shows at once, but what it lacks counts only once everything was read as it is now.
  const [known, setKnown] = useState(false);
  if (!known && live && !pending && files !== undefined && asks.every(current)) setKnown(true);
  // Never against what the chat's state says already, while what it means is being read.
  const sure = known && (!merging || current(changes)) && (state?.needsYou === false || done(waiting));
  const empty = !failed && !board.isError && !scheduled.isError && !checklist.isError && !stopped && !count && !work.working.length && !work.todo.length && !upcomingTasks.length && !watch.length;
  const close = () => {
    panel?.toggle();
    document.querySelector<HTMLElement>('[data-opens="panel"]')?.focus();
  };
  return (
    <div className={styles.page} data-simple="">
      <div className={styles.shade} />
      <div className={styles.bar}>
        <Tooltip content="Bot settings" side="bottom">
          <Button variant="quiet" size="md" iconOnly round aria-label="Bot settings" onClick={() => navigate({ id: "settings", tab: "projects", for: key })}><Settings /></Button>
        </Tooltip>
        <Tooltip content="Close" side="bottom">
          <Button className={styles.close} variant="quiet" size="md" iconOnly round aria-label="Close" onClick={close}><X /></Button>
        </Tooltip>
      </div>
      <div className={styles.scroll}>
        <header className={styles.who}>
          {bot === undefined ? null : <ProjectAvatar project={bot} size={88} own={stopped ? { needs: false, blocked: state?.waitEndedNotice?.tone === "danger" } : undefined} />}
          <h2>{bot?.title}</h2>
        </header>
        {read ? (
          <div className={styles.groups}>
            {failed ? <p role="alert">Some requests couldn’t load. Check the chat.</p> : null}
            {stopped ? (
              <Group title="Stopped" needs>
                <div className={styles.request}>
                  <p>{stopped.line}</p>
                  {canEnd ? <div className={styles.choices}><OpenModels /></div> : null}
                </div>
              </Group>
            ) : null}
            {count ? (
              <Group title="Needs you" needs {...(count > 1 ? { count } : {})}>
                {takeovers.map(({ id }) => <Takeover key={id} project={project} sessionId={id} screens={screens} />)}
                {requests.map((request) => {
                  const dismiss = <DismissAsk input={{ projectRef, messageId: request.id, part: request.part ?? 0 }} disabled={off} onDismiss={() => void waiting.refetch()} />;
                  return (
                    <div className={styles.request} key={`${request.id}:${String(request.part)}`}>
                      <p>{request.title}</p>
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
                          <Button variant="secondary" onClick={() => goToMessage(key, request.id, request.part === undefined ? undefined : {
                            id: request.id, part: request.part, quote: quoteOf(request.quote ?? request.title),
                          })}>{request.action}</Button>
                          {request.part !== undefined && dismisses ? dismiss : null}
                        </div>
                      )}
                    </div>
                  );
                })}
                {merges.map(({ repo, number, title }) => (
                  <div className={styles.request} key={`${repo}#${String(number)}`}>
                    <p>{TO_MERGE}</p>
                    <small>{title}</small>
                    <div className={styles.choices}>
                      <Button variant="secondary" onClick={() => navigate(panelRoute(project, { tab: "prs", pr: { repo, number } }))}>Open change</Button>
                    </div>
                  </div>
                ))}
              </Group>
            ) : null}
            {work.working.length > 0 || watch.length > 0 ? (
              <Group title={stopped ? "Paused" : "In progress"}>
                {watch.length > 0 ? <div className={styles.screens}>{watch.map((screen) => <LiveScreen key={screen.id} screen={screen} bot={bot?.title ?? "The bot"} />)}</div> : null}
                <ul>
                  {work.working.map((item, index) => stopped
                    ? <li key={item.id} className={styles.row} data-work="paused"><span className={styles.mark}><StateGlyph state="paused" /></span><span className={styles.words}>{item.text}</span></li>
                    : <Working key={item.id} project={project} item={item} phase={index} />)}
                </ul>
              </Group>
            ) : null}
            {work.todo.length > 0 ? (
              <Group title="To do">
                <ul>
                  {work.todo.map((item) => <li key={item.id} className={styles.row} data-work="todo"><span className={styles.mark}><Circle aria-hidden /></span><span className={styles.words}>{item.text}</span></li>)}
                </ul>
              </Group>
            ) : null}
            {upcomingTasks.length > 0 ? (
              <Group title="Coming up">
                <ul>
                  {upcomingTasks.map(({ entry, day, time, zone, repeats }) => (
                    <li key={entry.automationId}>
                      <details>
                        <summary className={styles.row}>
                          <span className={styles.mark}>{repeats ? <Repeat2 aria-label="Repeats" /> : <Clock aria-hidden />}</span>
                          <span className={styles.words}>{entry.name}<small>{day} {time}{zone ? ` ${zone}` : ""}</small></span>
                          <ChevronRight aria-hidden className={styles.more} />
                        </summary>
                        <div className={styles.detail}>
                          {/* The bot's own prompt is its note to itself, not the reminder's words: only a person's is shown. */}
                          {entry.prompt !== entry.name && !entry.createdBy.startsWith("lead:") ? <p>{entry.prompt}</p> : null}
                          <Button variant="secondary" size="sm" onClick={() => navigate({ id: "settings", tab: "automations", for: key })}>Manage schedule</Button>
                        </div>
                      </details>
                    </li>
                  ))}
                </ul>
              </Group>
            ) : null}
            {board.isError || scheduled.isError || checklist.isError ? <p role="alert">Some tasks couldn’t load.</p> : null}
            {/* Its line is kept until it can be said, so what is under it doesn't move. */}
            {empty ? <p className={styles.nothing}>{sure ? "Nothing pending" : "\u00a0"}</p> : null}
            {(known || files !== undefined) && (files || pins.length) ? (
              <section>
                <ul>
                  {files ? <Opens icon={<FileText />} title="Files and reports" onOpen={() => navigate(panelRoute(project, listView("artifacts")))} /> : null}
                  {pins.length ? <Opens icon={<Pin />} title="Pinned messages" onOpen={() => navigate(panelRoute(project, listView("pinned")))} /> : null}
                </ul>
              </section>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
