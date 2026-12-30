// The screen host: which component each route shows, so the router stays the one place routes meet screens.
import { memo, useState, type ReactNode } from "react";
import { Arriving, cx, preloadable, preloadWhenIdle } from "../../ui";
import { Boundary } from "../../src/Boundary";
import { onWeb } from "../../src/web";
import { toHash, type ProjectKey, type Screen } from "./routes";
import { projectPanel } from "./panel";
import { ChatScreen } from "../chat";
import type { ProjectRef } from "../chat/slots";
import s from "./shell.module.css";

// Each screen is its own chunk, loaded when its route first opens: the app starts by parsing the shell and the one
// screen it shows, not all of them (startup time and idle memory, perf/budgets.ts).
const OnboardingScreen = preloadable(() => import("../onboarding/OnboardingScreen").then((m) => m.OnboardingScreen));
// Settings is loaded once the app has painted (preloadScreens), so its first open shows at once.
const settings = () => import("../settings/SettingsScreen");
const SettingsScreen = preloadable(() => settings().then((m) => m.SettingsScreen));
/** Settings opens as a sheet over the app (Shell); the sheet ships in Settings' chunk. */
export const SettingsSheet = preloadable(() => import("../settings/SettingsSheet").then((m) => m.SettingsSheet));
export const MissingBot = preloadable(() => import("./MissingBot").then((m) => m.MissingBot));
const ScreensPage = preloadable(() => import("../screensPage/ScreensPage").then((m) => m.ScreensPage));
const FactoryScreen = preloadable(() =>
  Promise.all([import("../factory/FactoryScreen"), import("../factory/FactoryTabs")]).then(
    ([{ FactoryScreen: Screen }, { FactoryTabs }]) =>
      function FactoryWithTabs(props: { readonly project: ProjectKey | null }) {
        return <Screen {...props} tabs={<FactoryTabs tab="output" />} />;
      },
  ),
);
const TimeScreen = preloadable(() =>
  Promise.all([import("../time/TimeScreen"), import("../factory/FactoryTabs")]).then(
    ([{ TimeScreen: Screen }, { FactoryTabs }]) =>
      function TimeWithTabs(props: { readonly order?: string | undefined }) {
        return <Screen {...props} tabs={<FactoryTabs tab="time" />} />;
      },
  ),
);
const StartScreen = preloadable(() => import("../start/StartScreen").then((m) => m.StartScreen));
const SetupScreen = preloadable(() => import("../setup/SetupScreen").then((m) => m.SetupScreen));

const commonSettings = { preload: () => settings().then((m) => m.preloadCommonSettings()) };

/** Loads, once the app has painted, the screens opened often enough that a wait on their first open would show. */
export const preloadScreens = (): void => {
  preloadWhenIdle(SettingsScreen, SettingsSheet, commonSettings);
  if (!onWeb()) preloadWhenIdle(projectPanel, ScreensPage, FactoryScreen);
};

/** The code of the screens under your name, loaded as a row is reached (preloadOnReach), before it is clicked. */
export const reachable = { screens: ScreensPage, factory: FactoryScreen, time: TimeScreen, settings: SettingsSheet } as const;

/** A screen in words, for its error card and the log, and its identity: a new key opens it afresh. */
export const screenPart = (screen: Screen): { key: string; words: string } => {
  switch (screen.id) {
    case "project":
      return { key: `project:${screen.project.machineId}/${screen.project.projectId}`, words: "the chat" };
    case "screens":
      return { key: "screens", words: "Screens" };
    case "factory":
      return { key: "factory", words: "Factory" };
    case "time":
      return { key: "time", words: "Agent time" };
    case "settings":
      return { key: "settings", words: "Settings" };
    case "projects.add":
      return { key: "projects.add", words: "Add bot" };
    case "connections":
      return { key: "connections", words: "Connections" };
    case "onboarding":
      return { key: "onboarding", words: "the connect screen" };
    case "setup":
      return { key: "setup", words: "Setup" };
    case "start":
      return { key: "start", words: "Get started" };
    case "home":
      return { key: "home", words: "the home screen" };
    case "session":
      return { key: `session:${screen.session}`, words: "the screen" };
  }
};

/**
 * Keeps the most recently visited bots' chats mounted in isolated `contain: strict` slots with `visibility: hidden`
 * so switching back to a warm bot flips visibility in one frame with its DOM, Chromium layout tree and scroll position
 * untouched, while `active={false}` gates window-level chrome (title bar, commands, island, clocks). Bounded to
 * `CHAT_POOL_MAX` entries and reset on hub switches to keep memory tight.
 */
const CHAT_POOL_MAX = 6;

interface PooledChat {
  readonly key: string;
  readonly project: ProjectRef;
  readonly message: string | null;
}

interface PoolState {
  readonly hub: string;
  /** Stable DOM order so switching bots never moves sibling nodes; only evicted slots are removed. */
  readonly entries: readonly PooledChat[];
  /** Most-recently-used keys (oldest at index 0). */
  readonly lru: readonly string[];
}

export const ChatPool = memo(
  function ChatPool({ hub, active }: { hub: string; active: Extract<Screen, { id: "project" }> | null }) {
    const activeKey = active === null ? null : `${active.project.machineId}/${active.project.projectId}`;
    const [pool, setPool] = useState<PoolState>(() => ({
      hub,
      entries: active === null || activeKey === null ? [] : [{ key: activeKey, project: active.project, message: active.message }],
      lru: activeKey === null ? [] : [activeKey],
    }));

    if (pool.hub !== hub) {
      setPool({
        hub,
        entries: active === null || activeKey === null ? [] : [{ key: activeKey, project: active.project, message: active.message }],
        lru: activeKey === null ? [] : [activeKey],
      });
    } else if (active !== null && activeKey !== null) {
      const existing = pool.entries.find((e) => e.key === activeKey);
      const needsLru = pool.lru.at(-1) !== activeKey;
      const needsMsg = existing !== undefined && existing.message !== active.message;
      if (existing === undefined || needsLru || needsMsg) {
        const nextLru = [...pool.lru.filter((k) => k !== activeKey), activeKey];
        let nextEntries: readonly PooledChat[];
        if (existing === undefined) {
          let evicted: string | undefined;
          if (nextLru.length > CHAT_POOL_MAX) {
            evicted = nextLru.shift();
          }
          nextEntries = [...pool.entries.filter((e) => e.key !== evicted), { key: activeKey, project: active.project, message: active.message }];
        } else if (needsMsg) {
          nextEntries = pool.entries.map((e) => (e.key === activeKey ? { ...e, message: active.message } : e));
        } else {
          nextEntries = pool.entries;
        }
        setPool({ hub, entries: nextEntries, lru: nextLru });
      }
    }

    return (
      <>
        {pool.entries.map((entry) => {
          const isActive = entry.key === activeKey;
          return (
            <div key={`${pool.hub}:${entry.key}`} className={cx(s.chatSlot, !isActive && s.chatHidden)} aria-hidden={!isActive || undefined} data-chat-hidden={isActive ? undefined : ""}>
              <Boundary part="the chat">
                <ChatScreen project={entry.project} active={isActive} {...(entry.message !== null ? { message: entry.message } : {})} />
              </Boundary>
            </div>
          );
        })}
      </>
    );
  },
  (a, b) => {
    if (a.hub !== b.hub) return false;
    if (a.active === b.active) return true;
    if (a.active === null || b.active === null) return false;
    return (
      a.active.project.machineId === b.active.project.machineId &&
      a.active.project.projectId === b.active.project.projectId &&
      a.active.message === b.active.message
    );
  },
);

/**
 * The screen the route names. Drawn again only when the screen changes, not the panel's view beside it (a project's
 * `panel`, which only the panel reads): a tab or an agent opened in the panel never draws the chat again.
 */
export const ScreenHost = memo(
  function ScreenHost({ screen }: { screen: Screen }) {
    return <Arriving fallback={<div aria-busy="true" />}>{screenFor(screen)}</Arriving>;
  },
  (a, b) => a.screen === b.screen || toHash(withoutPanel(a.screen)) === toHash(withoutPanel(b.screen)),
);

const withoutPanel = (screen: Screen): Screen => {
  if (screen.id !== "project" || screen.panel === undefined) return screen;
  const { panel: _panel, ...chat } = screen;
  return chat;
};

function screenFor(screen: Screen): ReactNode {
  switch (screen.id) {
    case "home":
      // Resolved by the frame to the last project; this shows only while the projects load or when there are none.
      return null;
    case "session":
      // A window of its own shows it (sessions/SessionWindow); the main window opens it in its project's panel.
      return null;
    case "project":
      return (
        <ChatScreen
          key={`${screen.project.machineId}/${screen.project.projectId}`}
          project={screen.project}
          {...(screen.message !== null ? { message: screen.message } : {})}
        />
      );
    case "screens":
      return <ScreensPage open={screen.open} />;
    case "factory":
      return <FactoryScreen project={screen.project} />;
    case "time":
      return <TimeScreen order={screen.orderId ?? undefined} />;
    case "projects.add":
    case "connections":
      // A modal over the screen it opened from (ProjectsHost, ConnectionsHost), which the route keeps on show (navigation.ts).
      return null;
    case "settings":
      return <SettingsScreen />;
    case "onboarding":
      return <OnboardingScreen hub={screen.hub ?? undefined} code={screen.code ?? undefined} />;
    case "setup":
      return <SetupScreen view={screen.view} />;
    case "start":
      return <StartScreen sample={screen.sample} again={screen.again === true} />;
  }
}
