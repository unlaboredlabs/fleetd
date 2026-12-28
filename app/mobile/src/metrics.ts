// The phone's part of what fleetd cloud's apps tell PostHog (desktop's shared/appMetrics.ts, which sends it, and
// shared/analytics.ts, the one list of what may leave): the app opened, a screen by its kind, a model connected, an
// approval answered, and an error with its release and place. Nothing goes from a self-hosted workspace, or with the
// switch in Settings off, or from a build that has none of this (metricsDevice.ts).
//
// An error waits with the workspace's report of it (appErrors.ts), on the phone, so the one a run ended on goes at the
// next start. It is marked, as it happens, with the workspace and person it happened to and what ran, and goes only
// while they are the ones shown: nothing from a self-hosted workspace follows the person to a cloud one, nor from while
// the switch was off. Pure, so tested (metrics.test.ts).
import type { KeptReport } from "./appErrors";
import { analyticsKey, AppMetrics, liveGrant, REPORTS_PER_HOUR, type HubState, type MetricsAction } from "./desktop";
import type { ChatInfoParams, ChatsParams, RootParams, SettingsParams } from "./hubContext";

/** What runs: the release, and the source map its places are read with (analytics.ts's phoneFrame). */
export interface Running {
  readonly release: string;
  readonly map: string;
}

export interface Mark extends Running {
  readonly owner: string;
}

/** The workspace shown. `owner` tells it and the person from any other on this phone (reads.ts readOwner). */
export interface Shown {
  readonly hub: string;
  readonly owner: string;
  readonly cloud: boolean;
  readonly state: () => HubState;
}

type Route = keyof RootParams | keyof ChatsParams | keyof ChatInfoParams | keyof SettingsParams;

/** Each of the app's screens by the name the desktop's has, so both count as one. */
export const SCREENS: Readonly<Record<Route, string>> = {
  Home: "home", Chats: "home", Chat: "project", Inbox: "project", InboxQuestion: "project", NewProject: "projects.add",
  Screen: "session", NewScreen: "start", ScreenList: "sessions", Phone: "phone", Computer: "screens", ComputerLog: "screens",
  BotDetails: "asked", Approvals: "asked", ApprovalDetails: "asked", ApprovedLog: "rules", Payments: "rules", WhoMerges: "rules",
  ChatInfo: "projects", Info: "projects", Icon: "projects", Photo: "accounts", Rename: "projects", Bots: "projects", Bot: "projects",
  Watching: "automations", Watcher: "automations", Memory: "bot-memory", Skills: "skills", Skill: "skills", SkillEdit: "skills",
  SkillHistory: "skills", SkillVersion: "skills", Artifacts: "artifacts", Artifact: "artifacts", ArtifactVersions: "artifacts",
  Dms: "activity", Dm: "activity", TurnSteps: "activity", Pr: "prs", ReviewNotes: "prs", AgentGroup: "agents", Agent: "agents", AgentStep: "agents",
  Vault: "vault", VaultItem: "vault", VaultEdit: "vault", VaultImport: "vault", VaultMove: "vault",
  Settings: "general", About: "general", Licence: "general", ConnectModel: "ai", Claude: "ai", Google: "ai", OpenAI: "ai",
  Devices: "devices", Billing: "hub.billing", AgentConnector: "connections", ConnectorConnection: "connections",
};
/** A route's name there; "home" for the app as a whole (ui/Caught.tsx's "App"), and before the first. */
const screenOf = (route: string | undefined): string => SCREENS[route as Route] ?? "home";

/** The places in a Hermes stack, the newest call last as PostHog has them. Nothing else of the stack is read. */
export const framesOf = (stack: string, map: string): object[] =>
  stack.split("\n").flatMap((line) => {
    const at = /^\s*at .*\(address at [^\s()]+:1:(\d{1,9})\)$/u.exec(line)?.[1];
    return at === undefined ? [] : [{ platform: "hermes", lang: "javascript", filename: "main.jsbundle", function: "?", colno: Number(at), in_app: true, chunk_id: map }];
  }).slice(0, 20).reverse();

const HOUR_MS = 3_600_000;

export interface PhoneMetrics {
  /** The workspace now shown, or none. */
  readonly show: (shown: Shown | null) => void;
  /** Whether the workspace shown is one it goes from, the switch aside: a fleetd cloud team signed in to, now live. */
  readonly offered: () => boolean;
  /** `owner`'s workspace is left, unless another is already shown. */
  readonly leave: (owner: string) => void;
  /** The link is up, or the switch is back on: this opening of the app counts, once. */
  readonly live: () => void;
  /** The app came back to the front: an opening of its own. */
  readonly front: () => void;
  readonly at: (route: string | undefined) => void;
  readonly did: (what: Extract<MetricsAction, string>) => void;
  /** What an error now is kept with, undefined when it may not go. */
  readonly mark: () => Mark | undefined;
  readonly errors: (reports: readonly KeptReport[]) => void;
  /** Drops what hasn't gone. */
  readonly stop: () => void;
}

/** `allowed`: whether this build and this phone's switch let anything go, asked again as each batch goes. */
export const phoneMetrics = (deps: { readonly allowed: () => boolean; readonly running: () => Running; readonly now: () => number }): PhoneMetrics => {
  let shown: Shown | null = null;
  let screen = screenOf(undefined);
  let hour = { start: 0, sent: 0 };
  const grant = (hub: string) => (shown?.hub === hub && deps.allowed() ? liveGrant(shown.cloud, shown.state()) : undefined);
  const sender = new AppMetrics("phone", () => deps.running().release, grant);
  const live = () => {
    // Between links there is no grant: what is open stays open, and the next link goes on with it.
    const given = shown === null ? undefined : grant(shown.hub);
    if (shown !== null && given !== undefined) sender.update(shown.hub, { key: analyticsKey(given), screen });
  };
  const show = (next: Shown | null) => {
    if (next?.owner !== shown?.owner) sender.stop();
    shown = next;
  };
  return {
    show,
    offered: () => shown !== null && liveGrant(shown.cloud, shown.state()) !== undefined,
    leave: (owner) => {
      if (shown?.owner === owner) show(null);
    },
    live,
    front: () => {
      sender.stop();
      live();
    },
    at: (route) => {
      screen = screenOf(route);
      live();
    },
    did: (what) => {
      if (shown !== null) sender.update(shown.hub, what);
    },
    mark: () => (shown?.cloud === true && deps.allowed() ? { owner: shown.owner, ...deps.running() } : undefined),
    errors: (reports) => {
      const now = deps.now();
      if (now - hour.start >= HOUR_MS) hour = { start: now, sent: 0 };
      for (const report of reports) {
        const mark = report.metrics;
        if (shown === null || mark?.owner !== shown.owner || hour.sent >= REPORTS_PER_HOUR) continue;
        hour.sent++;
        sender.error(shown.hub, report, { release: mark.release, screen: screenOf(report.screen), frames: framesOf(report.stack, mark.map) });
      }
    },
    stop: () => sender.stop(),
  };
};
