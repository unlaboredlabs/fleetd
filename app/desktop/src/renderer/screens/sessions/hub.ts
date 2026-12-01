// The Sessions views' data from the hub (contracts browser.rs): a project's sessions (browser_sessions, read again on
// each browser.session event), each as the views show it, with its agent from the agents list; and a recorded session's
// files (browser_recording_get, a piece at a time): its steps (actions.jsonl), the page after each step (dom.jsonl) and
// its video. Only from a hub that says it serves sessions (`browser_sessions` in its ready frame).
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { BrowserAction, BrowserSession as HubSession, ProjectRef, ScreenWait } from "../../../shared/contracts";
import { useData, useDataLayer, useToolQuery } from "../../src/data/react";
import { selectLiveAgents, type LiveAgent } from "../../src/data/selectors";
import { parseMs } from "../live/format";
import type { ProjectKey } from "../shell/routes";
import { browserFailed, browserPart, browserSaid, openedTitle, shellWords } from "../../../shared/steps";
import { actionLine, type BrowserSession, type PhoneDevice, type ScreenWaiting, type SessionAction, type SessionState } from "./model";

export { shellWords } from "../../../shared/steps";

/** The hub feature that says it serves sessions (panel/tabs.ts gates the view on it too). */
export const FEATURE = "browser_sessions";

/** Where a hub session stands, as the views say it; a state from a newer hub reads as ended. */
export const viewState = (row: Pick<HubSession, "state" | "control" | "takeoverReason">): SessionState => {
  switch (row.state) {
    case "live":
      if (row.control === "human") return "yours";
      if (row.control === "handing_back") return "handingBack";
      return row.takeoverReason === undefined ? "running" : "asking";
    case "uploading":
      return "saving";
    case "recorded":
      return "ended";
    case "lost":
      return "lost";
    case "expired":
      return "expired";
    default:
      return "ended";
  }
};

export type SessionAgent = BrowserSession["agent"];

/** The agent that opened it: its task's, or the project's lead; a finished one the list no longer has, unnamed. */
export const agentOf = (agents: readonly LiveAgent[] | undefined, row: Pick<HubSession, "taskId" | "threadId" | "projectRef">): SessionAgent => {
  const found = agents?.find((a) => (row.taskId === undefined ? a.row.threadRef?.threadId === row.threadId : a.row.taskId === row.taskId));
  if (found !== undefined) return { laneId: found.row.laneId, title: found.row.title, role: found.row.role };
  if (row.taskId === undefined) return { laneId: `lead:${row.projectRef.machineId}/${row.projectRef.projectId}`, title: "Lead", role: "lead" };
  return { laneId: row.taskId, title: "Its agent" };
};

type RecordedFile = "actions" | "dom" | "video" | "video_mp4";
const RECORDED: ReadonlySet<string> = new Set<RecordedFile>(["actions", "dom", "video", "video_mp4"]);
const isRecorded = (file: string): file is RecordedFile => RECORDED.has(file);

type DeviceKind = NonNullable<BrowserSession["kind"]>;
const DEVICES: ReadonlySet<string> = new Set<DeviceKind>(["android", "ios", "linux_desktop", "mac"]);
const isDevice = (kind: string | undefined): kind is DeviceKind => kind !== undefined && DEVICES.has(kind);

/** A hub session as the views show it: no frames or steps until its recording is read. */
export const fromHub = (row: HubSession, agent: SessionAgent): BrowserSession => {
  const start = parseMs(row.startedAt);
  const end = parseMs(row.endedAt);
  const files = (row.files ?? []).map((f) => f.file).filter(isRecorded);
  return {
    id: row.sessionId,
    projectRef: row.projectRef,
    agent,
    purpose: row.purpose,
    ...(isDevice(row.kind) ? { kind: row.kind } : {}),
    ...(isDevice(row.kind) && row.model !== undefined ? { model: row.model } : {}),
    state: viewState(row),
    startedAt: row.startedAt,
    ...(row.endedAt === undefined ? {} : { endedAt: row.endedAt }),
    ...(row.takeoverReason === undefined ? {} : { handoff: { reason: row.takeoverReason, at: 0 } }),
    actions: [],
    ...(files.length > 0 && start !== undefined && end !== undefined ? { recording: { durationMs: Math.max(0, end - start), files } } : {}),
    ...(row.credentialsFilled === undefined || row.credentialsFilled === 0 ? {} : { credentialsFilled: row.credentialsFilled }),
    ...(row.note === undefined ? {} : { note: row.note }),
    ...(row.openedBy === undefined ? {} : { openedBy: row.openedBy.name }),
    ...((row.kind === "ios" || row.kind === "android") && row.controls !== undefined && row.state === "live" ? { device: deviceOf(row) } : {}),
    ...(row.state === "live" && row.rtc === true ? { rtc: true as const } : {}),
    ...(row.machineId === undefined ? {} : { machineId: row.machineId }),
    // What its agent did last, while it is live (a hub that names it: screen_thumbs).
    ...(row.state === "live" && row.step !== undefined ? { now: stepWords(row.step) } : {}),
  };
};

/** A phone's device from its row: only what it says, so a control the machine didn't check never shows. */
const deviceOf = (row: HubSession): PhoneDevice => ({
  controls: row.controls ?? [],
  ...(row.orientation === undefined ? {} : { orientation: row.orientation }),
  ...(row.fold === undefined ? {} : { fold: row.fold }),
  ...(row.folds === undefined || row.folds.length === 0 ? {} : { folds: row.folds }),
  ...(row.appearance === undefined ? {} : { appearance: row.appearance }),
  ...(row.textSize === undefined ? {} : { textSize: row.textSize }),
});

/** Who a session is for in the views: the person who opened it themselves, else its agent. */
export const ownerOf = (agents: readonly LiveAgent[] | undefined, row: HubSession): SessionAgent =>
  row.openedBy === undefined ? agentOf(agents, row) : { laneId: "", title: row.openedBy.name };

/** One line of actions.jsonl (contracts BrowserAction), as far as the views read it. */
export interface HubAction {
  readonly seq: number;
  readonly offsetMs: number;
  readonly tool: string;
  readonly args?: unknown;
  readonly ok: boolean;
  readonly result?: string;
  readonly url?: string;
  readonly target?: HubTarget;
}

/** The element a step acted on, as the node read it just before (contracts StepTarget). */
export interface HubTarget {
  readonly ref?: string;
  readonly selector: string;
  readonly backendNodeId?: number;
  readonly frameBox?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

/** One line of dom.jsonl (contracts DomSnapshot). */
export interface HubDom {
  readonly seq: number;
  readonly offsetMs: number;
  readonly url: string;
  readonly title: string;
  readonly html: string;
}

/** What agent-browser was told in a command line (its command and what follows), or [] when it drives no page: the
 * weightiest of the line's browser commands, as the step's words say it (shared/steps.ts browserPart). */
export const browserWords = (command: string): string[] => browserPart(command) ?? [];

/** A CSS selector, not one of agent-browser's own refs (`@e3`) or locators (`text=…`). */
const cssOf = (target: string | undefined): string | undefined =>
  target === undefined || target === "" || target.startsWith("@") || /^[a-z]+=/u.test(target) ? undefined : target;

const hostOf = (url: string | undefined): string | undefined => {
  if (url === undefined) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
};

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const field = (args: unknown, key: string): string | undefined => (typeof args === "object" && args !== null ? str((args as Record<string, unknown>)[key]) : undefined);

const COMMAND_WORDS: Readonly<Record<string, string>> = {
  hover: "Pointed at the page",
  check: "Ticked a box",
  uncheck: "Unticked a box",
  scroll: "Scrolled the page",
  scrollintoview: "Scrolled the page",
  screenshot: "Took a screenshot",
  back: "Went back",
  forward: "Went forward",
  reload: "Reloaded the page",
  eval: "Ran a script on the page",
  close: "Closed the browser",
  upload: "Uploaded a file",
  drag: "Dragged on the page",
};

/** An agent-browser command as a step. */
const commandStep = (base: Pick<SessionAction, "at" | "by" | "ok" | "failed">, words: readonly string[], result: string | undefined): SessionAction => {
  const [verb = "", a, b] = words;
  const sel = cssOf(a);
  const withSel = sel === undefined ? {} : { selector: sel };
  switch (verb.toLowerCase()) {
    case "open":
    case "goto":
    case "navigate":
      return { ...base, kind: "open", target: a ?? "" };
    case "click":
    case "dblclick":
      return { ...base, kind: "click", target: a ?? "", ...withSel };
    case "fill":
    case "type":
      return { ...base, kind: "type", target: a ?? "", text: b ?? "", ...withSel };
    case "press":
    case "key":
      return { ...base, kind: "press", target: a ?? "" };
    case "select":
      return { ...base, kind: "command", text: b === undefined || b === "" ? "Chose an option" : `Chose “${b}”`, target: a ?? "", ...withSel };
    case "snapshot":
      return { ...base, kind: "read", target: "the page" };
    case "get": {
      const what = words.slice(2).join(" ");
      const sel2 = cssOf(what);
      return {
        ...base,
        kind: "read",
        target: a === "text" && what !== "" ? what : `the page’s ${a ?? "contents"}`,
        ...(result === undefined ? {} : { text: result.split("\n")[0] ?? "" }),
        ...(a === "text" && sel2 !== undefined ? { selector: sel2 } : {}),
      };
    }
    case "wait":
      return { ...base, kind: "wait", target: words.slice(1).join(" "), ...withSel };
    default: {
      // Anything else in the browser's own words (shared/steps.ts), never its verb as typed.
      const said = COMMAND_WORDS[verb.toLowerCase()] ?? browserSaid(words, "past")?.text ?? "Used the browser";
      return { ...base, kind: "command", text: said, target: words.slice(1).join(" "), ...withSel };
    }
  }
};

/** One line of actions.jsonl as a step, or undefined for one that touched no page (agent-browser's own help, a line
 * with no browser command in it); the 1Password reference a fill names is never part of it. */
export const stepOf = (a: HubAction): SessionAction | undefined => {
  const step = stepWithout(a);
  const t = a.target;
  if (step === undefined || t === undefined) return step;
  // What the node saw the step act on outranks what the command named: a ref (`@e3`) has a selector here too.
  return { ...step, ...(t.selector === "" ? {} : { selector: t.selector }), ...(t.frameBox === undefined ? {} : { box: t.frameBox }) };
};

const stepWithout = (a: HubAction): SessionAction | undefined => {
  const base = { at: a.offsetMs, by: "agent" as const, ...(a.ok ? {} : { ok: false }) };
  switch (a.tool) {
    case "agent-browser": {
      const command = field(a.args, "command") ?? "";
      const words = browserPart(command);
      if (words === undefined) return undefined;
      // Failed only when the browser said so, or the line was that one command: the shell's exit may be a command
      // chained after it (`… && rg x`), and a page that loaded is never "failed".
      const failed = browserFailed(command, a.ok, a.result);
      const step = commandStep({ at: a.offsetMs, by: "agent", ...(failed === undefined ? {} : { ok: false, failed }) }, words, a.result);
      // An open's page by the title agent-browser answered with.
      const title = step.kind === "open" ? openedTitle(a.result) : undefined;
      return title === undefined ? step : { ...step, text: title };
    }
    case "session_start":
      return { ...base, kind: "start" };
    case "session_end":
      return { ...base, kind: "end" };
    case "fill_credential": {
      const target = field(a.args, "target");
      const sel = cssOf(target);
      const site = hostOf(a.url) ?? "the page";
      return { ...base, kind: "fill_login", target: target ?? "", credential: { site, source: "1password" }, ...(sel === undefined ? {} : { selector: sel }) };
    }
    case "request_takeover":
      return { ...base, kind: "ask", text: field(a.args, "reason") ?? "" };
    case "takeover":
    case "take_over":
      return { ...base, by: "person", kind: "take_over" };
    case "handback":
    case "hand_back":
      return { ...base, by: "person", kind: "hand_back" };
    default:
      return { ...base, kind: "command", text: a.tool.replaceAll("_", " ") };
  }
};

/** The desktop tool's actions, in words (contracts DesktopAction). */
const DESKTOP_WORDS: Readonly<Record<string, string>> = {
  screenshot: "Took a screenshot",
  left_click: "Clicked",
  right_click: "Right-clicked",
  middle_click: "Middle-clicked",
  double_click: "Double-clicked",
  triple_click: "Triple-clicked",
  mouse_move: "Moved the pointer",
  left_click_drag: "Dragged",
  scroll: "Scrolled",
  wait: "Waited",
  cursor_position: "Read the pointer’s place",
};

/** agent-device's verbs, in words; a quoted name after one goes in quotes (Tapped “Add to cart”). */
const DEVICE_WORDS: Readonly<Record<string, string>> = {
  tap: "Tapped",
  click: "Tapped",
  press: "Pressed",
  fill: "Typed in",
  type: "Typed",
  swipe: "Swiped",
  scroll: "Scrolled",
  open: "Opened",
  launch: "Opened",
  install: "Installed",
  back: "Went back",
  home: "Went to the home screen",
  screenshot: "Took a screenshot",
  snapshot: "Read the screen",
};

/** An agent-device command line as a step in words. */
const deviceWords = (command: string): string => {
  const words = shellWords(command);
  const at = words.findIndex((w) => w === "agent-device" || w.endsWith("/agent-device"));
  const [verb = "", ...rest] = words.slice(at + 1).filter((w) => !w.startsWith("--"));
  if (verb === "") return "Drove the device";
  const said = DEVICE_WORDS[verb.toLowerCase()];
  const what = rest.join(" ");
  if (said === undefined) return `Ran ${[verb, what].filter((w) => w !== "").join(" ")}`;
  if (what === "") return said;
  return what.startsWith("@") || what.includes(".") ? `${said} ${what}` : `${said} “${what}”`;
};

/** A step of the agent's in one line: an agent-browser command as the replay words it, a device or desktop one too. */
export const stepWords = (step: BrowserAction): string => {
  const args = (typeof step.args === "object" && step.args !== null ? step.args : {}) as Record<string, unknown>;
  const failed = step.ok ? "" : " · failed";
  switch (step.tool) {
    case "agent-device":
      return `${deviceWords(str(args["command"]) ?? "")}${failed}`;
    case "desktop": {
      const action = str(args["action"]) ?? "";
      const text = str(args["text"]);
      if (action === "type" && text !== undefined) return `Typed “${text}”${failed}`;
      if (action === "key" && text !== undefined) return `Pressed ${text}${failed}`;
      if ((action === "launch" || action === "agent_desktop") && text !== undefined) return `Ran ${text}${failed}`;
      return `${DESKTOP_WORDS[action] ?? "Used the desktop"}${failed}`;
    }
    default: {
      const said = stepOf(step);
      return said === undefined ? "Working in the page" : actionLine(said).words;
    }
  }
};

/** The page a step found: after the step before it (an opened page: after itself), or the last read before it. */
export const pageFor = (doms: readonly HubDom[], seq: number, opened: boolean): HubDom | undefined => {
  let found: HubDom | undefined;
  for (const d of doms) if (opened ? d.seq <= seq : d.seq < seq) found = d;
  return found ?? (opened ? undefined : doms.find((d) => d.seq <= seq));
};

/** The lines of a JSONL file, each parsed; a line that isn't JSON is left out. */
export const jsonLines = <T>(text: string): T[] =>
  text.split("\n").flatMap((line) => {
    if (line.trim() === "") return [];
    try {
      return [JSON.parse(line) as T];
    } catch {
      return [];
    }
  });

/** A recording's steps, each with the page it found (its HTML, made into structure only when opened). */
export const stepsOf = (actions: readonly HubAction[], doms: readonly HubDom[]): SessionAction[] =>
  actions
    .toSorted((a, b) => a.seq - b.seq)
    .flatMap((a) => {
      const step = stepOf(a);
      if (step === undefined) return [];
      const page = pageFor(doms, a.seq, step.kind === "open" || step.kind === "start");
      return [page === undefined ? step : { ...step, page: { url: page.url, title: page.title, html: page.html } }];
    });

const EMPTY: readonly HubSession[] = [];
const ALL = {} as const;

/** A project's sessions, newest first as the hub lists them, while the hub serves them. */
export function useSessions(project: ProjectKey): readonly BrowserSession[] {
  const on = useData((st) => st.features.includes(FEATURE));
  const projectRef: ProjectRef = { machineId: project.machineId, projectId: project.projectId };
  const rows = useToolQuery("browser_sessions", { projectRef }, { enabled: on }).data?.sessions ?? EMPTY;
  // Read here too, so a session names its agent where nothing else reads the agents (a session's own window).
  useToolQuery("agents_list", ALL, { enabled: on });
  const agents = useData(selectLiveAgents);
  return useMemo(() => rows.map((row) => fromHub(row, ownerOf(agents, row))), [rows, agents]);
}

const NO_WAITS: readonly ScreenWaiting[] = [];

/** The caller's own waits for a screen of this project, oldest first. */
const STAGES: readonly string[] = ["waiting", "starting", "installing", "failed"];

/** The hub's ScreenWait as the list shows it; a stage from a newer hub reads as starting. */
export const waitOf = (w: ScreenWait): ScreenWaiting => ({
  id: w.waitId,
  kind: w.kind as ScreenWaiting["kind"],
  machineId: w.machineId,
  since: w.since,
  ahead: w.ahead,
  stage: (STAGES.includes(w.stage ?? "waiting") ? (w.stage ?? "waiting") : "starting") as ScreenWaiting["stage"],
  ...(w.pr === undefined ? {} : { pr: w.pr.number }),
  ...(w.threadId === undefined ? {} : { threadId: w.threadId }),
  ...(w.error === undefined ? {} : { error: w.error }),
});

export function useScreenWaits(project: ProjectKey): readonly ScreenWaiting[] {
  const on = useData((st) => st.features.includes(FEATURE));
  const projectRef: ProjectRef = { machineId: project.machineId, projectId: project.projectId };
  const waits = useToolQuery("browser_sessions", { projectRef }, { enabled: on }).data?.waits;
  return useMemo(
    () => (waits === undefined ? NO_WAITS : waits.map(waitOf)),
    [waits],
  );
}

/** A recorded session's files, read once (a recording never changes): its steps with their pages, and its video. */
export interface Recording {
  readonly actions: readonly SessionAction[];
  readonly video?: Blob;
  /** A phone's device, as its recording names it (modelIn). */
  readonly model?: string;
}

/**
 * The device a phone's recording names ("iPad Pro 11-inch (M5) (16GB)"): its first `device` step's model, else what its
 * simulator started as ("… on iOS 27.2"). A session row loses its model once the screen ends, so a replay reads it here.
 */
export const modelIn = (actions: readonly HubAction[]): string | undefined => {
  for (const a of actions) if (a.tool === "device" && field(a.args, "model") !== undefined) return field(a.args, "model");
  const started = actions.find((a) => a.tool === "sim_start");
  return started === undefined ? undefined : field(started.args, "device")?.split(" on ")[0];
};


/** Reads a recording's file from the hub, a piece at a time, until it is all here. */
export function useRecording(session: BrowserSession): { readonly data?: Recording; readonly error: boolean } {
  const layer = useDataLayer();
  const files = session.recording?.files;
  const query = useQuery({
    queryKey: ["browser_recording", session.id, files],
    enabled: files !== undefined && files.length > 0,
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
    queryFn: async (): Promise<Recording> => {
      /** The file's pieces in order, each decoded natively: a char at a time took 23-38 s for a 529 MB video. */
      const read = async (file: RecordedFile): Promise<Array<Uint8Array<ArrayBuffer>>> => {
        const parts: Array<Uint8Array<ArrayBuffer>> = [];
        let offset = 0;
        // A file is at most what retention keeps; 2 000 pieces of 512 KB is past any recording's size.
        for (let i = 0; i < 2_000; i++) {
          const outcome = await layer.call("browser_recording_get", { sessionId: session.id, file, offset });
          if (!outcome.ok) throw new Error(outcome.error.message);
          const piece = Uint8Array.fromBase64(outcome.output.dataB64);
          parts.push(piece);
          offset += piece.length;
          if (outcome.output.done || piece.length === 0) break;
        }
        return parts;
      };
      const text = async (file: RecordedFile) => {
        if (files?.includes(file) !== true) return "";
        // Streamed, so a character split between two pieces decodes whole.
        const decoder = new TextDecoder();
        return (await read(file)).map((p) => decoder.decode(p, { stream: true })).join("") + decoder.decode();
      };
      const [actions, doms] = await Promise.all([text("actions"), text("dom")]);
      // A browser's video is WebM; an Android emulator's, a Linux desktop's (fragmented, from their H.264) and an iOS
      // simulator's (simctl's own) are MP4.
      const [file, type] = files?.includes("video_mp4") === true ? (["video_mp4", "video/mp4"] as const) : (["video", "video/webm"] as const);
      // Made from the pieces as they are, without joining them into one more copy of the whole video first.
      const video = files?.includes(file) === true ? new Blob(await read(file), { type }) : undefined;
      const lines = jsonLines<HubAction>(actions);
      const model = session.kind === "ios" ? modelIn(lines) : undefined;
      return { actions: stepsOf(lines, jsonLines<HubDom>(doms)), ...(video === undefined ? {} : { video }), ...(model === undefined ? {} : { model }) };
    },
  });
  return { ...(query.data === undefined ? {} : { data: query.data }), error: query.isError };
}
