// The bot in the reply's place (shared/wake.ts, the person's pick of W792's designs, for every turn since W852, for the
// whole turn since W949): while your message waits on a reply, the bot at the chat's end in its own look thinking or
// working, in a slot that comes with your message and that the reply takes (never on the lead's own turns, which
// mostly end quietly: shared/wake.ts chatWake; its timing, shared/wakeHold.ts), and one quiet line beside it: what the lead does now in plain words (shared/steps.ts:
// "Editing index.html"), a light passing through them while it is at it (Shimmer.tsx). Never anonymous dots, and a
// clock only once it has done nothing but think for a minute. A click or Enter on the line opens the
// turn's last few steps above it, in the same words; a second click, a press outside or Escape closes them. Past
// RETRY_SAID_MS of Claude not serving it, the line says so ("Claude is overloaded, retrying…"). While the lead can't
// take it, one plain line instead says why; a start that never came, that it didn't start, with Restart lead beside
// it. A cloud bot asleep arrives asleep, stirs, and wakes with its computer's steps, one quiet word beside it that rises
// out as the next rises in. A failed try slumps, with the whole reason, when it tries again by itself, and a Try again
// that goes at once when pressed; a press that starts nothing says why beside it.
import { Suspense, useEffect, useState, type ReactNode } from "react";
import type { RecentSteps as RecentStepsView } from "./RecentSteps";
import type { TransientStatus } from "../../../shared/chatActivity";
import { plainWords, StepText } from "../agents/StepText";
import { useSteady } from "../../../shared/steady";
import { leadLaneId } from "../../../shared/turnWords";
import { accountAtLimit, askedAt, atWork, endedAt, lineKey, needsModel, restartNote, STIR_MS, tryAgainNow, waitingFor, wakePose, wakeWords, workingLine, type Wake } from "../../../shared/wake";
import { useData, useDataLayer } from "../../src/data/react";
import { projectKey, type DataState, type ProjectKey } from "../../src/data/store";
import { Avatar, Popover, PopoverContent, PopoverTrigger, preloadable, preloadWhenIdle, retryChunk } from "../../ui";
import { usePicture } from "../projects/ProjectAvatar";
import { navigate } from "../shell/navigation";
import { activityWords, useStepWords } from "../../src/stepWords";
import { leadTurnSince } from "./activity";
import type { ProjectRef } from "./slots";
import { useChatWake, useHubNow, useTransientStatus } from "./wake";
import { Shimmer } from "./Shimmer";
import s from "./wake.module.css";
import { ConnectModel } from "./ConnectModel";

/** The size of the bot in the reply's place: its face reads at a glance, a step under a bubble's line pair. */
const BOT_SIZE = 36;

/**
 * The bot in the reply's place, in the slot the chat keeps for it (shared/wakeHold.ts): empty, at the bot's own height,
 * until `shown`; then the bot, as the wait is now, or as it last was while it is held on after the wait.
 */
export function WakeRow({ project, writing, shown }: { project: ProjectRef; writing: boolean; shown: boolean }) {
  const key = projectKey(project);
  const live = useChatWake(key, writing);
  const status = useTransientStatus(key);
  const [last, setLast] = useState(live);
  if (live !== undefined && live !== last) setLast(live);
  // A transient system activity when the lead is idle (or just ended a wait) reuses the exact same row under the lead's bubble.
  if (live === undefined && status !== undefined) {
    return <ActivityStatus project={project} status={status} />;
  }
  const wake = live ?? last;
  if (!shown || wake === undefined)
    return (
      <div className={s.row} data-wake="slot" data-glide="row" aria-hidden>
        <span className={s.bot} />
      </div>
    );
  return <Woken project={project} wake={wake} status={status} />;
}

/** Transient status from a live `chat.activity` event, shown under the lead's bubble until done. */
function ActivityStatus({ project, status }: { project: ProjectRef; status: TransientStatus }) {
  const key = projectKey(project);
  const summary = useData((d) => d.projects[key]);
  const picture = usePicture(summary);
  const pose = status.tone === "danger" ? "error" : "idle";
  const toneClass = status.tone === "danger" ? s.statusDanger : status.tone === "warning" ? s.statusWarning : undefined;
  return (
    <div className={s.row} data-wake="activity" data-glide="row" role="status" aria-label={status.label} title={status.detail}>
      <span className={s.bot}>
        <Avatar name={summary?.title ?? ""} size={BOT_SIZE} src={picture} bot={pose} color={summary?.avatarColor} shape={summary?.avatarShape} />
      </span>
      <span className={toneClass === undefined ? s.reason : `${s.reason} ${toneClass}`}>
        <Swap id={`activity:${String(status.seq)}`}>{status.label}</Swap>
      </span>
    </div>
  );
}

function Woken({ project, wake, status }: { project: ProjectRef; wake: Wake; status?: TransientStatus | undefined }) {
  const key = projectKey(project);
  const summary = useData((d) => d.projects[key]);
  const picture = usePicture(summary);
  const [stirred, setStirred] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setStirred(true), STIR_MS);
    return () => clearTimeout(timer);
  }, []);
  const working = atWork(wake);
  // Ticks only for the words that go by the clock: a slow start's, a long thought's, Claude's retries, a failed start's next try.
  const now = useHubNow(wake.phase === "waking" || (wake.phase === "thinking" && wake.since !== undefined) || wake.phase === "failed" || (wake.phase === "working" && wake.retry !== undefined));
  const doing = useLeadStep(key);
  // Since when its steps are this turn's; opened mid-turn, with no start among the events this app has, since your message it answers.
  const since = useData((state) => {
    const start = leadTurnSince(state, key);
    const idle = endedAt(state.chatStates[key]?.leadIdleAt, state.chatTurnEnds?.[key]);
    if (start !== undefined && (idle === undefined || start >= idle)) return start;
    if (state.chats[key]?.cached === true) return undefined;
    const messages = state.chats[key]?.messages;
    const asked = waitingFor(messages, false) ? askedAt(messages) : undefined;
    return asked === undefined ? undefined : Math.max(asked, idle ?? 0);
  });
  // What holds it up, a slow start or Claude's retries outrank the step: they are what the person needs to know.
  const said = wakeWords(wake, now) ?? workingLine(wake, doing, now);
  // A reason, or that the lead didn't start: a line that wraps, not a word that gives way to the next.
  const plain = wake.phase === "failed" || wake.phase === "held" || wake.phase === "unstarted";
  // The step at work: its words give way to the next.
  const step = working && wakeWords(wake, now) === undefined;
  const activityLabel = step && status !== undefined && status.endsWait !== true ? status.label : undefined;
  const words =
    activityLabel !== undefined ? (
      <Swap id={`activity:${String(status?.seq)}`}>
        <Shimmer>{activityLabel}</Shimmer>
      </Swap>
    ) : said === undefined ? undefined : step ? (
      <span className={s.counted}>
        <Swap id={lineKey(wake, said.words)}>
          <Shimmer>
            <StepText text={said.words} />
          </Shimmer>
        </Swap>
        {said.count === undefined ? null : <span className={s.count} aria-hidden>{said.count}</span>}
      </span>
    ) : said.count === undefined ? (
      working || wake.phase === "waking" ? <Shimmer>{said.words}</Shimmer> : said.words
    ) : (
      <span className={s.counted}>
        <Shimmer>{said.words}</Shimmer>
        <span className={s.count} aria-hidden>{said.count}</span>
      </span>
    );
  // A live status for what it does, never a slow start's count: read out every second it drowns everything else.
  return (
    <div className={s.row} data-wake={wake.phase} data-glide="row" role="status" aria-label={activityLabel ?? (said === undefined ? (wake.phase === "working" || wake.phase === "writing" ? "Working" : "Thinking") : plainWords(said.words))}>
      <span className={s.bot}>
        <Avatar name={summary?.title ?? ""} size={BOT_SIZE} src={picture} bot={wakePose(wake, stirred)} color={summary?.avatarColor} shape={summary?.avatarShape} />
      </span>
      {step && said !== undefined ? (
        <TurnSteps project={project} since={since} doing={doing}>
          {words}
        </TurnSteps>
      ) : (
        <span className={plain ? s.reason : s.words}>
          {words === undefined ? null : plain ? words : <Swap id={said?.count === undefined ? (said?.words ?? "") : "slow"}>{words}</Swap>}
          {wake.phase === "failed" ? <TryAgain key={`${wake.reason}|${String(wake.retryAt)}`} project={project} /> : null}
          {wake.phase === "unstarted" ? <RestartLead project={project} /> : null}
          {wake.phase === "held" && needsModel(wake.reason) ? <ConnectModel className={s.act} /> : null}
          {wake.phase === "held" && accountAtLimit(wake.reason) ? (
            <button type="button" className={s.act} onClick={() => navigate({ id: "settings", tab: "ai" })}>AI &amp; models</button>
          ) : null}
        </span>
      )}
    </div>
  );
}

const refOf = (key: ProjectKey) => {
  const at = key.indexOf("/");
  return { machineId: key.slice(0, at), projectId: key.slice(at + 1) };
};
const leadActivityOf = (st: DataState, key: ProjectKey) => st.live.lanes[leadLaneId(refOf(key))]?.activity?.activity;

/** What the lead does now in plain words, held steady through its short tool calls (shared/steady.ts); undefined while
 * it only thinks. */
function useLeadStep(key: ProjectKey): string | undefined {
  const activity = useData((st) => leadActivityOf(st, key));
  // Drawn again once the words load, a moment after the first paint (src/stepWords.ts).
  useStepWords();
  // A computer's start is the wake's own to say (wakeWords), never held over as a step.
  const now = activity === undefined || activity.kind === "starting" ? undefined : activityWords(activity);
  return useSteady(now, now ?? "", now === undefined);
}

const RecentSteps = preloadable(() =>
  import("./RecentSteps").then((m) => m.RecentSteps, retryChunk<typeof RecentStepsView>("RecentSteps")),
);
preloadWhenIdle(RecentSteps);
export const preloadRecentSteps = () => RecentSteps.preload();

/** The line as a button: pressed, the turn's last few steps open above it. */
function TurnSteps({ project, since, doing, children }: { project: ProjectRef; since: number | undefined; doing: string | undefined; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className={s.line} aria-label={open ? "Hide the bot’s steps" : "The bot’s steps this turn"}>
          {children}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className={s.steps} aria-label="The bot’s steps this turn" onOpenAutoFocus={(e) => e.preventDefault()}>
        {open ? (
          <Suspense fallback={<div className={s.stepsNote} aria-busy="true">{doing ?? "Reading its steps…"}</div>}>
            <RecentSteps project={project} since={since} doing={doing} />
          </Suspense>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

/** In a chat nothing is said in yet: why its lead couldn't start, and when it will (EmptyChat). */
export function StartFailedLine({ project, wake }: { project: ProjectRef; wake: Wake }) {
  const now = useHubNow(true);
  return (
    <p className={s.reason} role="status">
      {wakeWords(wake, now)?.words}
      <TryAgain project={project} />
    </p>
  );
}

/** Try again: the start's waiting try goes now. A press that started nothing says why beside it (shared/wake.ts tryAgainNote). */
function TryAgain({ project }: { project: ProjectRef }) {
  const layer = useDataLayer();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string>();
  return (
    <>
      <button
        type="button"
        className={s.act}
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setNote(undefined);
          void tryAgainNow(() => layer.call("chat_start_now", { projectRef: project })).then((said) => {
            setNote(said);
            setBusy(false);
          });
        }}
      >
        Try again
      </button>
      {note === undefined ? null : (
        <span className={s.note} role="status">
          {note}
        </span>
      )}
    </>
  );
}

/** Restart lead, beside a start that never came: the lead's Restart lead (project_set leadRestart), and what it came to. */
function RestartLead({ project }: { project: ProjectRef }) {
  const layer = useDataLayer();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string>();
  return (
    <>
      <button
        type="button"
        className={s.act}
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setNote(undefined);
          void layer
            .call("project_set", { ...project, leadRestart: true })
            .then(restartNote, (error: unknown) => restartNote({ ok: false, error: { message: error instanceof Error ? error.message : String(error) } }))
            .then((said) => {
              setNote(said);
              setBusy(false);
            });
        }}
      >
        Restart bot
      </button>
      {note === undefined ? null : (
        <span className={s.note} role="status">
          {note}
        </span>
      )}
    </>
  );
}

/** Words that give way to the next: the old rise out as the new rise in, on the spring. `id` names what they say. */
function Swap({ id, children }: { id: string; children: ReactNode }) {
  const [shown, setShown] = useState<{ id: string; node: ReactNode; old?: { id: string; node: ReactNode } | undefined }>({ id, node: children });
  if (shown.id !== id) setShown({ id, node: children, old: { id: shown.id, node: shown.node } });
  else if (shown.node !== children) setShown({ ...shown, node: children });
  const leaving = shown.old?.id;
  useEffect(() => {
    if (leaving === undefined) return;
    const timer = setTimeout(() => setShown((x) => ({ id: x.id, node: x.node })), 420);
    return () => clearTimeout(timer);
  }, [leaving]);
  return (
    <span className={s.swap}>
      {shown.old === undefined ? null : (
        <span key={`old:${shown.old.id}`} className={s.out} aria-hidden data-leaving>
          {shown.old.node}
        </span>
      )}
      <span key={shown.id} className={shown.old === undefined ? undefined : s.in}>
        {shown.node}
      </span>
    </span>
  );
}
