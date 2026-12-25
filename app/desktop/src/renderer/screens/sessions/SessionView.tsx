// One screen (a browser session, or a device's), in the panel's wide width. Above it one slim line: back to the list,
// what it is for, who has it and for how long, and its one or two controls at the line's end. Under the line the
// screen, as large as the panel holds it at its own shape: a phone as its real device (DeviceStage: in 3D, or flat,
// with its toolbar beside it), a browser or a desktop in a plain window whose bar says where it is. While it runs the agent's screen shows what the agent does, in one quiet line
// under it, and Take over. Taken over, the line says you're in control and, on a browser, the window's bar becomes its
// address bar (where it is, back, forward, reload); your clicks and keys go to the page, and Hand back gives it to the
// agent, which looks at the page again and goes on. A screen a person opened themselves (New screen) is theirs from its
// start, with no agent: End closes it, and its recording goes to the hub as any screen's. An agent that asks you to
// take over says why above the page.
// Once it has ended: its replay, the recording in the same frame; Steps opens its steps beside it, each step a jump to
// its moment and a way into the page's snapshot at that step. A login filled from 1Password is a step in words; its
// value is never on the hub to show, nor in a snapshot.
import { Activity, AppWindow, ArrowLeft, ArrowRight, ChevronLeft, CornerUpLeft, Hand, KeyRound, ListOrdered, ListTree, Pause, Play, RotateCcw, RotateCw, Square } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { Button, EmptyState, StateGlyph, Text, Tooltip, Truncate, cx, toast } from "../../ui";
import { clockFormat } from "../../../shared/clock";
import { machineLabel, RUNNER_ID } from "../../../shared/providers";
import { useData, useDataLayer } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { noPageYet } from "../../../shared/noPage";
import { display } from "../../../shared/shortcuts";
import { ProfilePill } from "../agents/parts";
import { useCommands } from "../palette";
import { useNow } from "../live/clock";
import { MiddleCut } from "../live/parts";
import { navigate } from "../shell/navigation";
import { listView, panelRoute, toHash, type ProjectKey } from "../shell/routes";
import {
  actionLine,
  ASKED_AGAIN,
  durationOf,
  ENDED_ASKING,
  fmtDuration,
  glyphOf,
  isLive,
  nodeLine,
  nowLine,
  spans,
  stepAt,
  STATE_TONE,
  STATE_WORD,
  TARGET_WORD,
  FRAME,
  frameSize,
  waitingFor,
  type BrowserSession,
  type FrameBox,
  type PageSnapshot,
  type PhoneDevice,
  type SessionAction,
} from "./model";
import { structureOf, targetName } from "./dom";
import { ScreenDownloads } from "./Downloads";
import { useRecording, useSessions } from "./hub";
import { addressOf, NAVIGATE, keepLast, pageNav, pictureOf, setControl, useAskAgain, useFrameInput, useLastPicture, useLiveFrame, useWatchAgain, type LastPicture, type PageNav } from "./live";
import { useVideo } from "./video";
import { useVideoRead, type VideoRead } from "./stream";
import { type Surface } from "./player";
import { useReplay, useSurfaceSize } from "./replay";
import { useWebmStream } from "./webm";
import { showWindow, useInItsWindow } from "./windows";
import { holdOnReload } from "../../src/held";
import { screenMark } from "./timing";
import { DeviceRail } from "./DeviceRail";
import { DeviceStage, useDevice, type Place, type StageView } from "./DeviceStage";
import { perfDrawn, usePerfOpen, useScreenPerf } from "./perf";
import { PerfPanel } from "./PerfPanel";
import s from "./sessions.module.css";

/** How long an empty page stays without words before it says what it waits for. */
const SLOW_MS = 1_000;

/** True once `on` has held for `ms`; false again as soon as it doesn't. */
function useAfter(on: boolean, ms: number): boolean {
  const [after, setAfter] = useState(false);
  useEffect(() => {
    if (!on) return undefined;
    const timer = window.setTimeout(() => setAfter(true), ms);
    return () => {
      window.clearTimeout(timer);
      setAfter(false);
    };
  }, [on, ms]);
  return after;
}

const clock = clockFormat();

/** Screens taken over in this window: a reload or the app's quiet restart would cut the person off mid-way (held.ts). */
const taking = new Set<string>();
holdOnReload(() => taking.size > 0);

/** One session; `windowed` in a window of its own (SessionWindow), which pops nothing out and links nowhere. */
export function SessionView({ project, id, windowed = false, onBack }: { project: ProjectKey; id: string; windowed?: boolean; onBack?: (() => void) | null }) {
  const all = useSessions(project);
  const session = all.find((x) => x.id === id);
  // A session's window has its sessions from the main window a moment after it opens.
  if (session === undefined && windowed && all.length === 0) return <div className={s.view} aria-busy="true" />;
  // Its own window has nowhere to go back to.
  const back = windowed || onBack === null ? undefined : (onBack ?? (() => navigate(panelRoute(project, listView("sessions")))));
  if (session === undefined) {
    return (
      <div className={s.view} data-screen="sessions.missing">
        {back === undefined ? null : (
          <div className={s.head}>
            <Button className={s.back} variant="quiet" size="sm" icon={<ChevronLeft aria-hidden />} onClick={back}>
              All screens
            </Button>
          </div>
        )}
        <EmptyState title="This screen isn’t here">It may be from before the workspace kept screens, or from another bot.</EmptyState>
      </div>
    );
  }
  const live = isLive(session);
  return (
    <section className={s.view} aria-label={session.purpose} data-screen={live ? "sessions.live" : "sessions.replay"}>
      {live ? (
        <Live key={session.id} session={session} windowed={windowed} back={back} />
      ) : (
        <>
          <Head session={session} windowed={windowed} back={back} controls={session.recording === undefined ? null : <PhoneWindow session={session} windowed={windowed} />} />
          {session.endedAsking === undefined ? null : <EndedAsking session={session} />}
          <Replay key={session.id} session={session} />
          {/* What its browser downloaded, to send to the chat: here, now that its card is no longer in the chat. */}
          <ScreenDownloads project={project} session={session} className={s.pageDownloads} />
        </>
      )}
    </section>
  );
}

function PhoneWindow({ session, windowed }: { session: BrowserSession; windowed: boolean }) {
  const { hub } = useDataLayer();
  if (windowed || session.phone === true || (session.kind !== "ios" && session.kind !== "android")) return null;
  return (
    <Tooltip content="Open in a new window">
      <Button variant="quiet" size="sm" iconOnly icon={<AppWindow aria-hidden />} aria-label="Open in a new window" onClick={() => showWindow(session.projectRef, session.id, hub)} />
    </Tooltip>
  );
}

/**
 * The view's one line: back, what it is for, its state in words beside its glyph, its agent (a link to its work), how
 * long it has run, then its controls at the end. Its start and the logins filled from 1Password are in the time's
 * tooltip; a key beside the time says some were.
 */
function Head({ session: x, windowed, back, controls }: { session: BrowserSession; windowed: boolean; back: (() => void) | undefined; controls?: ReactNode }) {
  const now = useNow(isLive(x));
  const simple = useData((d) => d.projects[projectKey(x.projectRef)]?.simpleMode === true);
  const agent = toHash(panelRoute(x.projectRef, { tab: "agents", agent: x.agent.laneId }));
  const filled = x.credentialsFilled === undefined ? "" : ` · ${String(x.credentialsFilled)} ${x.credentialsFilled === 1 ? "login" : "logins"} filled from 1Password`;
  const who =
    x.agent.role === undefined ? (
      <Truncate size="xs" tone="quiet" expand="none">
        {x.agent.title}
      </Truncate>
    ) : (
      <ProfilePill role={x.agent.role} profile={x.agent.profile} />
    );
  return (
    <div className={s.head}>
      {back === undefined ? null : (
        <Tooltip content="All screens">
          <Button className={s.back} variant="quiet" size="sm" iconOnly icon={<ChevronLeft aria-hidden />} aria-label="All screens" onClick={back} />
        </Tooltip>
      )}
      <h2 className={s.title}>
        <Truncate size="md" strong expand="none">
          {x.purpose}
        </Truncate>
      </h2>
      <span className={s.headState}>
        <StateGlyph state={glyphOf(x.state)} label={STATE_WORD[x.state]} phase={1} />
        {/* Cut short, after the title, when the head is too narrow for it and the controls; the glyph says it too. */}
        <Truncate size="xs" tone={STATE_TONE[x.state]} strong={x.state === "asking" || x.state === "yours"} expand="none">
          {STATE_WORD[x.state]}
        </Truncate>
      </span>
      {/* Simple view has no agents: what the screen is for says enough. */}
      {x.openedBy !== undefined || simple ? null : windowed ? (
        <Tooltip content={x.agent.title}>
          <span className={s.agentLink}>{who}</span>
        </Tooltip>
      ) : (
        <Tooltip content={`Open its agent: ${x.agent.title}`}>
          <a className={s.agentLink} href={agent} aria-label={`Open its agent: ${x.agent.title}`}>
            {who}
          </a>
        </Tooltip>
      )}
      <Tooltip content={`started ${clock.format(new Date(x.startedAt))}${filled}`}>
        <span className={s.headTime}>
          {x.credentialsFilled === undefined ? null : <KeyRound aria-hidden className={s.key} />}
          <Text size="xs" tone="quiet" tabular>
            {fmtDuration(durationOf(x, now))}
          </Text>
        </span>
      </Tooltip>
      <span className={s.headGap} />
      {controls}
    </div>
  );
}

/**
 * The page now, as large as the view holds it, what the agent does under it, and the one control (Take over or Hand
 * back) at the end of the line; its steps come with its recording, once it ends. Beside Take over, the pop-out takes
 * the page over in a window of its own; while the screen is in its window, this one shows that and offers to bring
 * that window forward. Taken over, ⌘⇧↩ (Ctrl+Shift+Enter) hands back: the app's keymap catches it in the capture
 * phase, so the page never sees those keys.
 */
function Live({ session: x, windowed, back }: { session: BrowserSession; windowed: boolean; back: (() => void) | undefined }) {
  const layer = useDataLayer();
  const yours = x.state === "yours";
  const away = useInItsWindow(x.id) && !windowed;
  // This window watches the page, unless the session's own window has it (that one watches it).
  const frame = useLiveFrame(x.id, !away, x.rtc === true);
  const picture = pictureOf(frame, x.id);
  const { again, jpeg } = useWatchAgain(x.id);
  const { surface: videoSurface, on: videoOn } = useVideo(x.id, !away, picture?.seq, again, jpeg, picture);
  // Until its first frame: the empty page, quiet; words only once it is slow to come.
  const slow = useAfter(frame === undefined && !away, SLOW_MS);
  // Its machine isn't linked this moment (it, or the hub, restarting): said over the last picture until its next frame.
  // Not while its frames come on this window's own peer: the machine is reached straight, and the picture is live.
  const waiting = useData((d) =>
    d.browserWaiting?.sessionId === x.id && d.browserRtc !== x.id ? `Waiting for ${machineLabel(d.machines, d.browserWaiting.machineId)}…` : undefined,
  );
  const phone = x.kind === "ios" || x.kind === "android";
  // The picture on screen now, kept as this view goes: an ended screen stays on it.
  const onScreen = useRef<(() => LastPicture | undefined) | undefined>(undefined);
  useEffect(() => {
    onScreen.current = () => {
      if (away || phone || frame === undefined) return undefined;
      const url = frame.url ?? picture?.url;
      if (videoOn && videoSurface.width > 0) return { src: videoSurface.element.toDataURL("image/jpeg", 0.9), width: videoSurface.width, height: videoSurface.height, url };
      return picture?.jpegB64 === undefined ? undefined : { src: `data:image/jpeg;base64,${picture.jpegB64}`, width: frame.width, height: frame.height, url };
    };
  });
  useLayoutEffect(
    () => () => {
      const last = onScreen.current?.();
      if (last !== undefined) keepLast(x.id, last);
    },
    [x.id],
  );
  const takes = yours && !away && (!phone || waiting === undefined);
  // A browser no page was opened in is one white rectangle: these words stand in its place. Yours, you open one.
  const noPage = x.kind === undefined && !yours && frame !== undefined ? noPageYet(frame.url ?? picture?.url, x.openedBy !== undefined) : undefined;
  // A press on the 3D device's display, as a point of the picture (DeviceStage sets it while 3D shows).
  const place = useRef<Place | null>(null);
  const input = useFrameInput(x.id, frame, takes, place);
  const page = useRef<HTMLDivElement>(null);
  // A browser's address bar, while the page is yours here, from a hub that relays it; a device's screen has none.
  const navigates = useData((d) => d.features.includes(NAVIGATE));
  const nav = useMemo(() => (takes && navigates && x.kind === undefined ? pageNav(layer.hub, x.id) : undefined), [takes, navigates, x.kind, layer.hub, x.id]);
  const [asking, setAsking] = useState<"human" | "agent" | null>(null);
  const [perfOn, setPerf] = usePerfOpen();
  const perfNow = useScreenPerf(x.id, perfOn && !away);
  const direct = useData((d) => d.browserRtc === x.id);
  const machineName = useData((d) => (x.machineId === undefined || (d.machines[x.machineId] === undefined && x.machineId !== RUNNER_ID) ? undefined : machineLabel(d.machines, x.machineId)));
  // The page's width in this screen's own pixels, read with each second's measures while the panel is open.
  const [shownWidth, setShownWidth] = useState<number | undefined>(undefined);
  useEffect(() => {
    const box = page.current?.getBoundingClientRect();
    setShownWidth(box === undefined ? undefined : box.width * window.devicePixelRatio);
  }, [perfNow]);
  // Taken over, the keys go to the page at once (in the window that has it).
  useEffect(() => {
    if (takes) page.current?.focus();
  }, [takes]);
  useEffect(() => {
    if (!takes) return;
    taking.add(x.id);
    return () => void taking.delete(x.id);
  }, [takes, x.id]);
  const control = (to: "human" | "agent") => {
    setAsking(to);
    void setControl(layer, x.id, to).then(() => setAsking(null));
  };
  const own = x.openedBy !== undefined;
  const [ending, setEnding] = useState(false);
  const end = () => {
    setEnding(true);
    void layer.call("screen_end", { sessionId: x.id }).then((out) => {
      setEnding(false);
      if (!out.ok) toast({ title: "Couldn’t end the screen", description: out.error.message, key: `end:${x.id}` });
    });
  };
  useCommands(
    [
      {
        id: "session.handBack",
        title: "Hand back the page",
        detail: "Give the page you took over back to its agent",
        group: "actions",
        enabled: () => takes && !own,
        run: () => control("agent"),
      },
      {
        id: "session.perf",
        title: "Show or hide the screen’s performance",
        detail: "Frames, delay and the machine behind the screen, shown beside it",
        group: "actions",
        enabled: () => !away,
        run: () => setPerf(!perfOn),
      },
      {
        id: "session.end",
        title: "End this screen",
        detail: "Close the screen you opened; its recording goes to the workspace",
        group: "actions",
        enabled: () => own,
        run: end,
      },
    ],
    [x.id, takes, own, away, perfOn],
  );
  const popOut = () => {
    if (!yours) control("human");
    showWindow(x.projectRef, x.id, layer.hub);
  };
  const popOutButton = windowed || (phone && x.phone !== true) ? null : (
    <Tooltip content="Take over in its own window">
      <Button variant="quiet" size="sm" iconOnly icon={<AppWindow aria-hidden />} aria-label="Take over in its own window" disabled={asking !== null} onClick={popOut} />
    </Tooltip>
  );
  const takeOver = (variant: "primary" | "secondary") => (
    <span className={s.controls}>
      {popOutButton}
      <Button variant={variant} size="sm" icon={<Hand aria-hidden />} disabled={asking !== null} onClick={() => control("human")}>
        Take over
      </Button>
    </span>
  );
  const controls = away ? (
    <Button variant="secondary" size="sm" icon={<AppWindow aria-hidden />} onClick={() => showWindow(x.projectRef, x.id, layer.hub)}>
      Show its window
    </Button>
  ) : own ? (
    <span className={s.controls}>
      {yours ? null : (
        <Button variant="secondary" size="sm" icon={<Hand aria-hidden />} disabled={asking !== null} onClick={() => control("human")}>
          Take control
        </Button>
      )}
      <Tooltip content="End this screen; its recording goes to the workspace">
        <Button variant="quiet" size="sm" icon={<Square aria-hidden />} disabled={ending} onClick={end}>
          {ending ? "Ending…" : "End"}
        </Button>
      </Tooltip>
    </span>
  ) : yours ? (
    <Tooltip content={`Give it back to its agent, which waits and sees the page as you leave it · ${display("session.handBack", window.fleetd.platform)}`}>
      <Button variant="secondary" size="sm" icon={<CornerUpLeft aria-hidden />} disabled={asking !== null} onClick={() => control("agent")}>
        Hand back
      </Button>
    </Tooltip>
  ) : x.state === "running" ? (
    takeOver("secondary")
  ) : null;
  const perfToggle = away ? null : (
    <Tooltip content={`${perfOn ? "Hide" : "Show"} performance · ${display("session.perf", window.fleetd.platform)}`}>
      <Button variant={perfOn ? "secondary" : "quiet"} size="sm" iconOnly icon={<Activity aria-hidden />} aria-label="Performance" aria-pressed={perfOn} onClick={() => setPerf(!perfOn)} />
    </Tooltip>
  );
  // What the agent does while it has the screen; nothing while you do, which the line says.
  const quiet = noPage !== undefined && x.now === undefined;
  const doing = ((x.state === "running" && !own) || x.state === "handingBack") && !quiet ? nowLine(x) : undefined;
  // A phone's toolbar (D652): its device's controls while it's yours here, only what its machine says works; the view's always.
  const rail = (view: StageView) => <DeviceRail sessionId={x.id} device={takes ? x.device : undefined} name={x.model ?? (x.kind === "ios" ? "iPhone" : "Android")} view={view} />;
  return (
    <>
      <Head
        session={x}
        windowed={windowed}
        back={back}
        controls={
          <>
            {perfToggle}
            {away ? null : <PhoneWindow session={x} windowed={windowed} />}
            {controls}
          </>
        }
      />
      <div className={cx(s.fill, s.liveFill)}>
        {x.state === "asking" && x.handoff !== undefined ? (
          <div className={s.ask} role="status">
            <span className={s.askWords}>
              <Text size="xs" tone="warning" strong>
                It asks you to take over
              </Text>
              <Text size="sm">{x.handoff.reason}</Text>
            </span>
            {takeOver("primary")}
          </div>
        ) : null}
        <div className={s.liveStage}>
        {/* What the agent does sits right under the screen, which leaves it its room. */}
        <div className={cx(s.stageFit, !phone && s.stageTop)} style={doing === undefined ? undefined : ({ "--below": "26px" } as CSSProperties)}>
          <Frame
            {...(frame === undefined || picture?.jpegB64 === undefined || noPage !== undefined
              ? {}
              : { image: { src: `data:image/jpeg;base64,${picture.jpegB64}`, seq: picture.seq, url: frame.url ?? picture.url, width: frame.width, height: frame.height } })}
            {...(frame !== undefined && (picture?.jpegB64 === undefined || noPage !== undefined) && frame.width > 0 && frame.height > 0
              ? { picture: { width: frame.width, height: frame.height } }
              : {})}
            videoSurface={videoSurface}
            videoOn={videoOn && noPage === undefined}
            kind={x.kind}
            yours={yours}
            pageRef={page}
            input={input}
            caption={away ? "It shows in its own window." : (waiting ?? noPage ?? (x.note || slow ? waitingFor(x) : undefined))}
            {...(away || waiting === undefined ? {} : { waiting })}
            {...(nav === undefined ? {} : { nav })}
            rail={rail}
            place={place}
            onDrawn={(seq, w, h) => perfDrawn(x.id, seq, w, h)}
            {...(x.model === undefined ? {} : { model: x.model })}
            {...(x.device === undefined ? {} : { device: x.device })}
          />
          {doing === undefined ? null : (
            <span className={s.doing}>
              <Truncate size="xs" tone="quiet" expand="none">
                {doing}
              </Truncate>
            </span>
          )}
        </div>
        {perfOn && !away ? (
          <PerfPanel
            now={perfNow}
            kind={x.kind}
            screen={frame === undefined ? undefined : { width: frame.width, height: frame.height }}
            shownWidth={shownWidth}
            direct={direct}
            machine={machineName}
            onClose={() => setPerf(false)}
          />
        ) : null}
        </div>
      </div>
    </>
  );
}

/**
 * The page at its own shape, as large as its stage holds it (container units): a phone as its device (DeviceStage), the
 * picture filling its display exactly, a browser or a desktop in a plain window whose bar says where it is; a browser
 * that is yours, its address bar. Never coloured
 * by who has it: the view's line says that. Yours, the page takes your clicks, keys and pastes (`input`); the agent's,
 * it only shows.
 */
function Frame({
  image,
  kind,
  yours = false,
  note,
  media,
  caption,
  waiting,
  url: given,
  mark,
  input,
  pageRef,
  nav,
  videoSurface,
  videoOn = false,
  rail,
  place,
  model,
  device,
  picture,
  replaySurface,
  still,
  onDrawn,
}: {
  /** An ended screen's last picture, over what plays there until it does. */
  still?: LastPicture | undefined;
  /** A JPEG drawn as the page (not under the H.264 canvas), of its own size: the performance panel counts it. */
  onDrawn?: (seq: number, width: number, height: number) => void;
  /** Where the live screen's H.264 is drawn (video.ts), over `image` while `videoOn` (it has a newer picture). */
  videoSurface?: Surface;
  videoOn?: boolean;
  /** The page now: a live frame, in its own pixels. */
  image?: { readonly src: string; readonly seq?: number; readonly url?: string | undefined; readonly width: number; readonly height: number };
  kind: BrowserSession["kind"];
  yours?: boolean;
  /** Quiet words at the end of a window's bar (a replay's: whose the page was, or which step's snapshot is open). */
  note?: string;
  /** What plays in the page's place (a recording's video). */
  media?: ReactNode;
  /** Words on an empty page: why nothing shows there. */
  caption?: string | undefined;
  /** Words over the page's last picture: why it doesn't move now (its machine is away). */
  waiting?: string;
  /** The page's address when there is no live frame (a replay's step's). */
  url?: string | undefined;
  /** What a step acted on, outlined where it was (in the video frame's pixels). */
  mark?: FrameBox | undefined;
  input?: ReturnType<typeof useFrameInput>;
  pageRef?: RefObject<HTMLDivElement | null>;
  /** The page is yours, a browser's: the bar is its address bar. */
  nav?: PageNav;
  /** A phone's toolbar, given its view's state. */
  rail?: (view: StageView) => ReactNode;
  /** Set to the 3D display's point lookup while it shows, for `input`. */
  place?: RefObject<Place | null>;
  /** Which device a phone is ("iPhone Duo"). */
  model?: string;
  /** A phone's device as its machine last said: how it is turned and folded. */
  device?: PhoneDevice;
  /** The size of the picture `media` draws (a replay's): the frame takes its shape, so nothing is letterboxed. */
  picture?: { readonly width: number; readonly height: number };
  /** The replay's player canvas, which a 3D device draws as its display. */
  replaySurface?: Surface;
}) {
  const takes = input !== undefined;
  const url = image?.url ?? still?.url ?? given;
  const phone = kind === "ios" || kind === "android";
  const size = frameSize(
    image,
    still ?? picture,
    videoSurface === undefined ? undefined : { on: videoOn, width: videoSurface.width, height: videoSurface.height },
  );
  const aspect = size === undefined ? 16 / 10 : size.width / size.height;
  // A phone's device takes the picture's shape: it stands up from the start, so its first frame lands without moving.
  const { body, pose } = useDevice(kind, model, device?.fold, device?.orientation, size);
  const ownPlace = useRef<Place | null>(null);
  const once = useRef(false);
  const painted = () => {
    if (once.current) return;
    once.current = true;
    requestAnimationFrame(() => screenMark("painted"));
  };
  const screenOf = (style: CSSProperties) => (
    <div
      ref={pageRef}
      className={s.screen}
      style={{ aspectRatio: String(aspect), ...style }}
      role={phone ? undefined : takes ? "application" : "img"}
      aria-label={phone ? undefined : takes ? "The page: your clicks and keys go to it" : `The page${url === undefined ? "" : `: ${url}`}`}
      tabIndex={takes && !phone ? 0 : undefined}
      {...(phone ? undefined : input)}
    >
      {media ??
        (image === undefined ? (
          <span className={s.blank}>{caption === undefined ? null : <Text size="xs" tone="quiet">{caption}</Text>}</span>
        ) : (
          <img
            src={image.src}
            alt=""
            draggable={false}
            onLoad={(e) => {
              painted();
              if (!videoOn && image.seq !== undefined) onDrawn?.(image.seq, e.currentTarget.naturalWidth, e.currentTarget.naturalHeight);
            }}
            data-seq={image.seq}
          />
        ))}
      {media === undefined && videoSurface !== undefined ? <SurfaceHost surface={videoSurface} className={s.video} on={videoOn} /> : null}
      {still === undefined ? null : <img src={still.src} alt="" draggable={false} className={s.video} data-on="" data-last="" />}
      {/* After the H.264 canvas, which fills the frame: the line is over the picture whichever shows it. */}
      {phone || waiting === undefined || image === undefined ? null : (
        <span className={s.waiting} role="status">
          <Text size="xs" tone="quiet">
            {waiting}
          </Text>
        </span>
      )}
      {mark === undefined ? null : (
        <span
          className={s.mark}
          data-target-box=""
          style={{
            left: `${String((mark.x / FRAME.width) * 100)}%`,
            top: `${String((mark.y / FRAME.height) * 100)}%`,
            width: `${String((mark.width / FRAME.width) * 100)}%`,
            height: `${String((mark.height / FRAME.height) * 100)}%`,
          }}
        />
      )}
    </div>
  );
  const shape = {
    "data-control": yours ? "you" : "agent",
    "data-shape": aspect < 1 ? "portrait" : undefined,
  } as const;
  if (phone && body !== undefined && pose !== undefined) {
    // The picture the device shows: the live view's player canvas (it holds the JPEGs too), or the replay's.
    const shown = media === undefined ? videoSurface : replaySurface;
    return (
      <DeviceStage
        body={body}
        pose={pose}
        surface={size === undefined ? undefined : shown}
        flatOnly={media !== undefined && replaySurface === undefined}
        screen={screenOf}
        rail={rail ?? (() => null)}
        waiting={size === undefined ? undefined : waiting}
        input={input}
        placeRef={place ?? ownPlace}
        label={model ?? (kind === "ios" ? "The iPhone" : "The phone")}
      />
    );
  }
  const screen = screenOf({});
  const where = kind === "linux_desktop" ? "Linux desktop" : kind === "mac" ? "" : url === undefined || url === "about:blank" ? "" : url;
  return (
    <div className={s.pageWindow} data-kind={kind ?? "browser"} {...shape} style={{ "--aspect": String(aspect) } as CSSProperties}>
      <div className={s.bar}>
        {kind === "mac" ? (
          <span className={s.macBadge} title={MAC_WARNING}>
            Agents’ Mac · not your account: never type your own passwords here
          </span>
        ) : nav === undefined ? (
          <span className={s.url}>{where === "" ? null : <MiddleCut text={where} />}</span>
        ) : (
          <Address url={url} nav={nav} onDone={() => pageRef?.current?.focus()} />
        )}
        {note === undefined ? null : (
          <span className={s.barNote}>
            <Text size="xs" tone="faint" tabular>
              {note}
            </Text>
          </span>
        )}
      </div>
      {screen}
    </div>
  );
}

/** Why the agents' Mac's screen is badged: an agent can paint a fake sign-in there, and anything typed is theirs to read. */
const MAC_WARNING =
  "This is the agents’ shared Mac, not your account. Agents can read and draw anything on it, a fake sign-in dialog included: never type your own passwords or an admin password here.";

/**
 * A browser's address bar, in the frame's bar while the page is yours: back, forward and reload, then where the page
 * is, which you edit to go elsewhere (Enter goes, Escape puts the page's address back). A blank page's is empty.
 */
function Address({ url, nav, onDone }: { url: string | undefined; nav: PageNav; onDone: () => void }) {
  // What you are typing; null while the bar shows where the page is.
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? (url === undefined || url === "about:blank" ? "" : url);
  // Each sends, then the page takes the keys again.
  const button = (label: string, icon: ReactNode, run: () => void) => (
    <Tooltip content={label}>
      <button
        type="button"
        className={s.navButton}
        aria-label={label}
        onClick={() => {
          run();
          onDone();
        }}
      >
        {icon}
      </button>
    </Tooltip>
  );
  return (
    <span className={s.address}>
      {button("Back", <ArrowLeft aria-hidden />, nav.back)}
      {button("Forward", <ArrowRight aria-hidden />, nav.forward)}
      {button("Reload", <RotateCw aria-hidden />, nav.reload)}
      <input
        className={s.addressInput}
        aria-label="Address"
        placeholder="Type an address"
        spellCheck={false}
        autoComplete="off"
        value={shown}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onBlur={() => setDraft(null)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            const to = addressOf(shown);
            setDraft(null);
            if (to === undefined) {
              e.currentTarget.blur();
              return;
            }
            nav.go(to);
            onDone();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setDraft(null);
            e.currentTarget.blur();
          }
        }}
      />
    </span>
  );
}

/** A step's time into the session, then its words: what it did, by the page's own names (what the agent clicked, as
 * the page it found calls it), a key beside a filled login; what the command named is its tooltip. */
function StepWords({ action }: { action: SessionAction }) {
  const html = action.page?.html;
  const selector = action.selector;
  const named = action.kind === "click" || action.kind === "type";
  const name = useMemo(() => (named && html !== undefined && selector !== undefined ? targetName(html, selector) : undefined), [named, html, selector]);
  const line = actionLine(action, name);
  return (
    <>
      <span className={s.at}>{fmtDuration(action.at)}</span>
      <span className={cx(s.words, line.who === "you" && s.you)} title={line.raw}>
        {line.login ? <KeyRound aria-hidden className={s.key} /> : null}
        <Truncate size="xs" tone={line.tone} lines={2} expand="none">
          {line.words}
        </Truncate>
      </span>
    </>
  );
}

const SPEEDS = [1, 2, 4] as const;

/**
 * The recording, the full width, and its steps behind Steps, closed until you open them. Play runs it; the scrubber's
 * ticks are the steps, a dithered stretch the time a person had the page; a step jumps to its moment, and the step on
 * screen is marked. A step's snapshot, opened from its line, takes the steps' place: the page's structure as that step
 * found it, what it acted on highlighted there and outlined on the page. Play, the scrubber, Back or Escape close it.
 */
function Replay({ session: x }: { session: BrowserSession }) {
  const last = useLastPicture(x.id);
  if (x.state === "saving" || x.state === "lost" || x.state === "expired" || x.recording === undefined) return <NoRecording session={x} last={last} />;
  return <Recorded session={x} last={last} />;
}

/** An ended screen on its last picture, laid out as its player is, so the recording takes its place without a move. */
function Still({ session: x, last, children }: { session: BrowserSession; last: LastPicture; children?: ReactNode }) {
  return (
    <div className={cx(s.fill, s.replay)} aria-busy={children === undefined || undefined}>
      <div className={s.stage}>
        <div className={s.player}>
          <div className={cx(s.stageFit, s.stageTop)} style={{ "--below": "40px" } as CSSProperties}>
            <Frame kind={x.kind} still={last} />
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

/** A screen that ended while it asked you to take it over, before you did: so, with Ask again until you asked. */
function EndedAsking({ session: x }: { session: BrowserSession }) {
  const again = useAskAgain(x);
  const asked = x.endedAsking?.askedAgain !== undefined;
  return (
    <div className={s.ask} role="status" data-ended-asking={asked ? "asked" : "ended"}>
      <span className={s.askWords}>
        <Text size="xs" tone={asked ? "quiet" : "warning"} strong>
          {ENDED_ASKING}
        </Text>
        <Text size="sm">{asked ? `${ASKED_AGAIN}.` : x.asked === undefined ? "Ask its agent to open a new one and ask you again." : `It asked: ${x.asked.reason}`}</Text>
      </span>
      {asked ? null : (
        <Button variant="primary" size="sm" icon={<RotateCcw aria-hidden />} disabled={again.busy} onClick={again.run}>
          Ask again
        </Button>
      )}
    </div>
  );
}

/** Why there is nothing to play: the recording is on its way, was lost, or retention deleted it. */
function NoRecording({ session: x, last }: { session: BrowserSession; last: LastPicture | undefined }) {
  const words =
    x.state === "ended"
      ? "It has no recording."
      : x.state === "saving"
      ? "Saving the recording. It plays here once the workspace has it."
      : x.state === "lost"
        ? `Its recording was lost${x.note === undefined ? "." : `: ${x.note}.`}`
        : "Its recording expired: the workspace keeps recordings for a while, then deletes them.";
  const said = (
    <Text size="sm" tone={x.state === "lost" ? "danger" : "quiet"}>
      {words}
    </Text>
  );
  if (last !== undefined) return <Still session={x} last={last}>{said}</Still>;
  return (
    <div className={cx(s.body, s.note)} data-state={x.state}>
      {said}
    </div>
  );
}

const NO_STEPS: readonly SessionAction[] = [];

/** A recorded session's files from the hub: its steps read once, its video played as it comes, both asked at once. */
function Recorded({ session: x, last }: { session: BrowserSession; last: LastPicture | undefined }) {
  const { data, error } = useRecording(x);
  const video = useVideoRead(x, true);
  if (error) {
    return (
      <div className={cx(s.body, s.note)} role="alert">
        <Text size="sm" tone="danger">
          Couldn’t read its recording from the workspace. Open it again to retry.
        </Text>
      </div>
    );
  }
  // Nothing of its video came, after a few tries: the reason, and a way to ask again. (A piece that fails later leaves
  // what came playing: the player says so under it.)
  if (video?.failed !== undefined && video.file.length === 0) return <ReadFailed video={video} className={cx(s.body, s.note)} />;
  // With a video, its frame shows at once and its first picture as soon as that is here; the steps join it as they come.
  if (data === undefined && video === undefined && last !== undefined) return <Still session={x} last={last} />;
  if (data === undefined && video === undefined) return <div className={s.body} aria-busy="true" aria-label="Reading its recording" />;
  // A phone's model as its recording names it where the session's row no longer does.
  const session = x.model === undefined && data?.model !== undefined ? { ...x, model: data.model } : x;
  return <Player session={session} actions={data?.actions ?? NO_STEPS} last={last} {...(video === undefined ? {} : { video })} />;
}

/** A recording's video that couldn't be read from the workspace, after a few tries: why, and Try again. */
function ReadFailed({ video, className }: { video: VideoRead; className?: string }) {
  return (
    <div className={cx(s.readFailed, className)} role="alert">
      <Text size="sm" tone="danger">
        Couldn’t read {video.file.length === 0 ? "its recording" : "the rest of its recording"} from the workspace
        {video.failed === undefined || video.failed === "" ? "." : `: ${video.failed.replace(/\.$/u, "")}.`}
      </Text>
      {video.retry === undefined ? null : (
        <Button variant="secondary" size="sm" onClick={video.retry}>
          Try again
        </Button>
      )}
    </div>
  );
}

/**
 * Plays a recording: its video when it has one (the video's clock leads), else a clock of its own over its steps.
 * Steps, at the end of its controls, opens them beside it (under it in a narrow panel) and closes them again.
 */
function Player({ session: x, actions, last, video }: { session: BrowserSession; actions: readonly SessionAction[]; last: LastPicture | undefined; video?: VideoRead }) {
  const phone = x.kind === "ios" || x.kind === "android";
  const resume = useRef(false);
  const duration = x.recording?.durationMs ?? actions.at(-1)?.at ?? 0;
  const media = useRef<HTMLVideoElement>(null);
  const [at, setAt] = useState(0);
  const [playing, setPlaying] = useState(false);
  // Until it is played or moved in, a screen that just ended stays on its last picture.
  const [begun, setBegun] = useState(false);
  const still = begun ? undefined : last;
  // An MP4 plays in the screen player (replay.ts): every frame, on the canvas the live view's frame takes too.
  const { state: replay, fallback, failed, loadedMs } = useReplay(
    video,
    (t) => setAt(t),
    () => setPlaying(false),
  );
  const picture = useSurfaceSize(replay?.surface, replay?.size);
  // Its first picture on screen, as a mark (timing.ts): the screen player's first, or the <video>'s.
  const marked = useRef(false);
  const replayed = useCallback(() => {
    if (marked.current) return;
    marked.current = true;
    screenMark("replay", x.id);
  }, [x.id]);
  useEffect(() => replay?.surface.onPicture(replayed), [replay, replayed]);
  // A WebM plays as it comes, through Media Source (webm.ts). Where that can't take it, it plays from a URL for its blob
  // once it is all here, made for as long as the player shows it; an MP4 the screen player couldn't decode too, from
  // where that one was.
  const streamed = useWebmStream(fallback ? video : undefined);
  const blob = useMemo(
    () => (streamed === undefined && video?.done === true && fallback ? new Blob([video.file as Uint8Array<ArrayBuffer>], { type: video.type }) : undefined),
    [video, fallback, streamed],
  );
  const resumeAt = useRef(0);
  useEffect(() => {
    resumeAt.current = at;
  }, [at]);
  useEffect(() => {
    const el = media.current;
    if (el === null || blob === undefined) return undefined;
    const url = URL.createObjectURL(blob);
    el.src = url;
    const from = resumeAt.current;
    if (from > 0) el.addEventListener("loadedmetadata", () => (el.currentTime = from / 1000), { once: true });
    return () => {
      el.removeAttribute("src");
      URL.revokeObjectURL(url);
    };
  }, [blob]);
  useEffect(() => {
    const el = media.current;
    if (el === null || streamed === undefined) return undefined;
    el.src = streamed;
    return () => el.removeAttribute("src");
  }, [streamed]);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const [open, setOpen] = useState<number | null>(null);
  const [steps, setSteps] = useState(false);
  useEffect(() => {
    if (media.current !== null) media.current.playbackRate = speed;
    replay?.replay.speed(speed);
  }, [speed, video, replay]);
  useEffect(() => {
    if (!playing || video !== undefined) return undefined;
    const timer = window.setInterval(() => {
      setAt((t) => {
        const next = Math.min(duration, t + 100 * speed);
        if (next >= duration) setPlaying(false);
        return next;
      });
    }, 100);
    return () => window.clearInterval(timer);
  }, [playing, speed, duration, video]);
  const step = stepAt(actions, at);
  const timeline = useRef<HTMLOListElement>(null);
  useEffect(() => {
    timeline.current?.querySelector('[aria-current="step"]')?.scrollIntoView({ block: "nearest" });
  }, [step, open, steps]);
  const yours = spans(actions, duration);
  // Where `t` is along the scrubber, in percent; a recording with no length puts everything at its start.
  const place = (t: number): string => `${String(duration === 0 ? 0 : (t / duration) * 100)}%`;
  const shown = open === null ? undefined : actions[open];
  // A step's page, as structure: given (the preview), or made from the HTML the node read, only once it is opened.
  const page = useMemo(() => shown?.snapshot ?? (shown?.page === undefined ? undefined : structureOf(shown.page.html, shown.selector)), [shown]);
  const to = (t: number) => {
    setBegun(true);
    setAt(t);
    if (media.current !== null) media.current.currentTime = t / 1000;
    replay?.replay.seek(t);
  };
  const play = () => {
    setBegun(true);
    setOpen(null);
    const r = replay?.replay;
    if (r !== undefined) {
      if (r.playing()) r.pause();
      else r.play();
      setPlaying(r.playing());
      return;
    }
    const v = media.current;
    if (v !== null) {
      if (v.paused) void v.play();
      else v.pause();
      return;
    }
    if (at >= duration) setAt(0);
    setPlaying((p) => !p);
  };
  const seek = (t: number) => {
    setOpen(null);
    to(t);
  };
  const pause = () => {
    media.current?.pause();
    replay?.replay.pause();
    setPlaying(false);
  };
  const finishScrub = () => {
    if (!resume.current) return;
    resume.current = false;
    if (at >= duration) return;
    if (replay === undefined) return play();
    replay.replay.play("resume");
    setPlaying(replay.replay.playing());
  };
  const snapshot = (i: number) => {
    pause();
    to(actions[i]?.at ?? 0);
    setOpen(i);
  };

  return (
    <div className={cx(s.fill, s.replay)}>
      <div className={cx(s.stage, steps && s.withSteps)}>
        <div className={s.player}>
          {/* Its controls sit right under the recording, which leaves them their room. */}
          <div className={cx(s.stageFit, !phone && s.stageTop)} style={{ "--below": "40px" } as CSSProperties}>
            <Frame
              kind={x.kind}
              caption={video === undefined ? (x.note ?? "This recording has no video. Its steps and pages are under Steps.") : undefined}
              url={actions.slice(0, step + 1).findLast((a) => a.page !== undefined)?.page?.url}
              mark={shown?.box}
              still={still}
              {...(picture === undefined ? {} : { picture })}
              {...(replay === undefined ? {} : { replaySurface: replay.surface })}
              {...(x.model === undefined ? {} : { model: x.model })}
              rail={(view) => <DeviceRail sessionId={x.id} device={undefined} name={x.model ?? "iPhone"} view={view} />}
              media={
                video === undefined ? undefined : replay !== undefined ? (
                  <SurfaceHost surface={replay.surface} />
                ) : !fallback || (blob === undefined && streamed === undefined) ? (
                  <span className={s.blank} aria-busy="true" />
                ) : (
                  <video
                    ref={media}
                    muted
                    playsInline
                    onPlay={() => setPlaying(true)}
                    onPause={() => setPlaying(false)}
                    onEnded={() => setPlaying(false)}
                    onLoadedData={replayed}
                    onTimeUpdate={(e) => setAt(e.currentTarget.currentTime * 1000)}
                  />
                )
              }
              note={shown !== undefined ? `Snapshot at ${fmtDuration(shown.at)}` : yours.some(([a, b]) => at >= a && at < b) ? "You had the page" : "Recording"}
            />
            {video?.failed === undefined ? null : <ReadFailed video={video} />}
            {failed === undefined ? null : (
              <span role="status">
                <Text size="xs" tone="quiet">
                  {failed}
                </Text>
              </span>
            )}
            <div className={s.transport} data-phone={phone || undefined}>
              <Button variant="quiet" size="sm" iconOnly icon={playing ? <Pause aria-hidden /> : <Play aria-hidden />} aria-label={playing ? "Pause" : "Play"} onClick={play} />
              <div className={s.scrub}>
                <span className={s.track} />
                {/* How far it can play while the rest of its video is still coming. */}
                {loadedMs === undefined ? null : <span className={s.loaded} data-loaded style={{ "--at": String(duration === 0 ? 0 : Math.min(1, loadedMs / duration)) } as CSSProperties} />}
                <span className={s.played} style={{ "--at": String(duration === 0 ? 0 : at / duration) } as CSSProperties} />
                {yours.map(([a, b]) => (
                  <span key={a} className={s.yoursSpan} style={{ left: place(a), width: place(b - a) }} />
                ))}
                {actions.map((a, i) => (
                  <span key={`${String(a.at)}:${String(i)}`} className={s.tick} style={{ left: place(a.at) }} />
                ))}
                <input
                  className={s.range}
                  type="range"
                  min={0}
                  max={duration}
                  step={phone ? 1 : 100}
                  value={at}
                  aria-label="Where in the recording"
                  aria-valuetext={`${fmtDuration(at)} of ${fmtDuration(duration)}`}
                  aria-description={phone && replay !== undefined ? "Left and right step one frame. Space plays or pauses." : undefined}
                  onPointerDown={(event) => {
                    if (!phone || event.button !== 0 || !event.isPrimary) return;
                    event.currentTarget.setPointerCapture(event.pointerId);
                    resume.current = playing;
                    if (playing) pause();
                  }}
                  onLostPointerCapture={finishScrub}
                  onKeyDown={(event) => {
                    if (!phone) return;
                    if (event.key === " ") {
                      event.preventDefault();
                      if (!event.repeat) play();
                    } else if (replay !== undefined && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
                      event.preventDefault();
                      pause();
                      seek(replay.replay.adjacent(event.key === "ArrowLeft" ? -1 : 1));
                    }
                  }}
                  onChange={(e) => seek(Number(e.currentTarget.value))}
                />
              </div>
              <Text size="xs" tone="quiet" tabular>
                {`${fmtDuration(at)} / ${fmtDuration(duration)}`}
              </Text>
              <div className={s.speed} role="group" aria-label="Speed">
                {SPEEDS.map((v) => (
                  <button key={v} type="button" className={s.speedOption} aria-pressed={speed === v} onClick={() => setSpeed(v)}>
                    {`${String(v)}×`}
                  </button>
                ))}
              </div>
              <Button
                variant={steps ? "secondary" : "quiet"}
                size="sm"
                icon={<ListOrdered aria-hidden />}
                aria-pressed={steps}
                onClick={() => {
                  setOpen(null);
                  setSteps((o) => !o);
                }}
              >
                Steps
              </Button>
            </div>
          </div>
        </div>
        {!steps ? null : shown !== undefined && page !== undefined ? (
          <Snapshot key={open} action={shown} snapshot={page} onClose={() => setOpen(null)} />
        ) : (
          <div className={s.steps}>
            <span className={s.stepsHead}>
              <Text size="xs" tone="quiet" strong>
                Steps
              </Text>
              <Text size="xs" tone="faint" tabular>
                {String(actions.length)}
              </Text>
            </span>
            <ol ref={timeline} className={s.log} aria-label="Its steps: each jumps the recording to its moment">
              {actions.map((a, i) => (
                <li key={`${String(a.at)}:${String(i)}`} className={cx(s.stepRow, i === step && s.current)}>
                  <button type="button" className={cx(s.step, s.jump)} aria-current={i === step ? "step" : undefined} onClick={() => seek(a.at)}>
                    <StepWords action={a} />
                  </button>
                  {a.snapshot === undefined && a.page === undefined ? (
                    <span className={s.snapSlot} />
                  ) : (
                    <Tooltip content="The page at this step">
                      <Button
                        variant="quiet"
                        size="sm"
                        iconOnly
                        className={s.snapOpen}
                        icon={<ListTree aria-hidden />}
                        aria-label={`The page at ${fmtDuration(a.at)}`}
                        onClick={() => snapshot(i)}
                      />
                    </Tooltip>
                  )}
                </li>
              ))}
            </ol>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * A step's page snapshot, where its steps were: the step in words, then the page's structure as it found it, one
 * element a line under its parent (its role, its name, its value); the elements it acted on are highlighted and say
 * what it did to them. A secret field says where its value came from and never shows it.
 */
function Snapshot({ action, snapshot, onClose }: { action: SessionAction; snapshot: PageSnapshot; onClose: () => void }) {
  const tree = useRef<HTMLOListElement>(null);
  useEffect(() => {
    tree.current?.querySelector("[data-target]")?.scrollIntoView({ block: "nearest" });
  }, []);
  const did = TARGET_WORD[action.kind];
  return (
    <section
      className={s.steps}
      aria-label={`The page at ${fmtDuration(action.at)}`}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <span className={s.stepsHead}>
        <Button variant="quiet" size="sm" icon={<ChevronLeft aria-hidden />} onClick={onClose} autoFocus>
          Steps
        </Button>
        <Text size="xs" tone="quiet" strong>
          {`The page at ${fmtDuration(action.at)}`}
        </Text>
      </span>
      <div className={cx(s.step, s.snapStep)}>
        <StepWords action={action} />
      </div>
      <ol ref={tree} className={cx(s.log, s.tree)} aria-label="The page’s structure">
        {snapshot.nodes.map((node, i) => {
          const line = nodeLine(node);
          const target = snapshot.targets.includes(i);
          return (
            <li key={i} className={cx(s.node, target && s.target)} style={{ "--depth": String(node.depth) } as CSSProperties} data-target={target ? "" : undefined}>
              <span className={s.role}>{line.role}</span>
              {line.name === undefined ? null : <span className={s.name}>{line.name}</span>}
              {line.value === undefined ? null : <span className={s.value}>{line.value}</span>}
              {line.hidden === undefined ? null : (
                <span className={s.hidden}>
                  {node.secret === "vault" ? <KeyRound aria-hidden className={s.key} /> : null}
                  {line.hidden}
                </span>
              )}
              {target && did !== undefined ? <span className={s.did}>{did}</span> : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** A screen player's canvas (surface.ts), put where the page goes: the same element for as long as the player lives
 * (`on`: shown, for the live view's canvas over its JPEG). */
function SurfaceHost({ surface, className = s.surface, on }: { surface: Surface; className?: string | undefined; on?: boolean }) {
  const host = useRef<HTMLSpanElement>(null);
  useEffect(() => surface.mount(host.current), [surface]);
  useEffect(() => surface.look(className, on), [surface, className, on]);
  return <span ref={host} className={s.surfaceHost} />;
}
