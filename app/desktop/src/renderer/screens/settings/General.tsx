// Settings › You › General: Appearance (and on the Mac the see-through sidebar) and time in the app, then
// Notifications (Notifications.tsx). The one status of updates (updates/model.ts) shows only while it asks something
// or this app checks, and stays once it showed; updating the workspace and its machines is its owners' and admins'
// (Machines › Updates), and the menu under your name offers it too. Last, one quiet line: this app's and the workspace's versions, for support,
// and fleetd's privacy policy, terms and support, each opened in the browser (shared/legal.ts).
import { useEffect, useState } from "react";
import { LEGAL_PAGES } from "../../../shared/legal";
import { SHARE_USAGE } from "../../../shared/shareUsage";
import { knownVersion, versionLabel } from "../../../shared/updates";
import { useAnalytics } from "../../src/analytics";
import { useReplays } from "../../src/replay/Replays";
import { useData, useDataLayer, useHasData, useHub } from "../../src/data/react";
import { canSeeThrough, Segmented, THEME_MODES, useSeeThrough, useTheme } from "../../ui";
import { useServes } from "../admin/role";
import { switchInbox, useInboxOn, useInboxServed } from "../inbox/on";
import { useUpdateStatus } from "../updates/hooks";
import { useAppUpdate } from "../updates/state";
import { UpdateStatus } from "../updates/UpdateStatus";
import { Notifications } from "./Notifications";
import { PersonalComputerSection } from "./PersonalComputer";
import { PageHead, SettingsRow, SettingsSection, SwitchRow } from "./parts";
import { useReveal } from "./reveal";
import s from "./settings.module.css";
import { onWeb } from "../../src/web";

export function General() {
  const { mode, setMode } = useTheme();
  return (
    <div className={s.scroll} data-screen="settings.general">
      <div className={s.column}>
        <PageHead title="General" />
        <SettingsSection title="App">
          <SettingsRow
            reveal="general.appearance"
            title="Appearance"
            control={<Segmented label="Appearance" options={THEME_MODES} value={mode} onChange={setMode} />}
          />
          {/* Only where the sidebar can be see-through: the Mac desktop app. */}
          {canSeeThrough() ? <SeeThroughSetting /> : null}
          {/* App presence is the desktop app's: main reads the OS's idle time. */}
          {onWeb() ? null : <PresenceSetting />}
          <AnalyticsSetting />
          <ReplaysSetting />
        </SettingsSection>
        {onWeb() ? null : <PersonalComputerSection />}
        <Notifications />
        <Update />
        <Experimental />
        <Foot />
      </div>
    </div>
  );
}

/**
 * The one status of updates, in the same words as Machines › Updates, while it asks something of someone (an update to
 * take, one going on, one that failed, a check that failed and its Try again) or this app checks: up to date says
 * nothing at rest. Once it showed, it stays until the page closes, so Check for Updates (the menu, the palette) lands on
 * its answer, Up to date too. On the web on fleetd cloud, none: the team updates itself.
 */
function Update() {
  const status = useUpdateStatus();
  const checking = useAppUpdate()?.app.kind === "checking";
  const updates = useServes("hub_update");
  const now = checking || status.action !== undefined || (status.kind !== "none" && status.kind !== "current");
  const [shown, setShown] = useState(false);
  if (now && !shown) setShown(true);
  if ((onWeb() && !updates) || !(now || shown)) return null;
  return (
    <SettingsSection title="Update">
      <UpdateStatus status={status} />
    </SettingsSection>
  );
}

/**
 * The page's foot, one quiet line: which fleetd this is, for support and to check an update came through (this app's
 * own, and the workspace's as its ready frame says it; nothing for a local build), then fleetd's own pages.
 */
/** What isn't settled yet, each a switch of the person's own: it follows them to their other devices. */
function Experimental() {
  const layer = useDataLayer();
  const on = useInboxOn();
  if (!useInboxServed()) return null;
  return (
    <SettingsSection title="Experimental">
      <SwitchRow
        reveal="general.inbox"
        title="Inbox"
        hint="Answer what a bot asks you one after the other."
        checked={on}
        onCheckedChange={(next) => void switchInbox(layer, next)}
      />
    </SettingsSection>
  );
}

function Foot() {
  // Search's Version and About land here: the line comes to view and takes the focus, or the first link does.
  const version = useReveal<HTMLDivElement>("general.updates", true);
  const about = useReveal<HTMLSpanElement>("general.about");
  const has = useHasData();
  const workspace = useData((d) => (d.hub.phase === "live" ? d.hub.version : undefined));
  const app = onWeb() ? undefined : window.fleetd.version;
  return (
    <div ref={version} className={s.foot} tabIndex={-1} data-screen-part="general.foot">
      {app !== undefined && knownVersion(app) ? <span data-version="app">{`This app: fleetd ${versionLabel(app)}`}</span> : null}
      {has && workspace !== undefined && knownVersion(workspace) ? <span data-version="workspace">{`Workspace: fleetd ${versionLabel(workspace)}`}</span> : null}
      <span ref={about} className={s.footLinks}>
        {LEGAL_PAGES.map((page) => (
          <button key={page.id} type="button" data-legal={page.id} onClick={() => void window.fleetd.openExternal(page.url)}>
            {page.title}
          </button>
        ))}
      </span>
    </div>
  );
}

/** The see-through sidebar (ui/seeThrough.ts), kept on this device and applied at once. */
function SeeThroughSetting() {
  const { on, setOn } = useSeeThrough();
  // Search finds it by Appearance's words ("see-through sidebar"), and lands beside it: an option of its own would show
  // on the web too.
  return <SwitchRow title="See-through sidebar" checked={on} onCheckedChange={setOn} />;
}

/** App presence (main/presence.ts): main reads and keeps the switch, so it holds before any window loads. */
function PresenceSetting() {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void window.fleetd.app.presence(null).then((value) => {
      if (live) setOn(value);
    });
    return () => {
      live = false;
    };
  }, []);
  return (
    <SwitchRow
      reveal="general.presence"
      title="Tell the workspace when I'm using the app"
      hint="Once a minute, the app tells the workspace whether it's in front and which bot is open, to measure your time per merged pull request. It never sends what you type or see."
      checked={on ?? true}
      disabled={on === null}
      onCheckedChange={(next) => void window.fleetd.app.presence(next).then(setOn)}
    />
  );
}

function AnalyticsSetting() {
  const { available, on, choose } = useAnalytics(useHub());
  return available ? (
    <SwitchRow
      reveal="general.analytics"
      title={SHARE_USAGE.title}
      line={SHARE_USAGE.line}
      checked={on}
      onCheckedChange={choose}
    />
  ) : null;
}

function ReplaysSetting() {
  const { available, usage, on, choose } = useReplays(useHub());
  return available ? (
    <SwitchRow
      reveal="general.replays"
      title="Share masked replays"
      line={usage
        ? "Record how you use chats, General, Factory and Time for PostHog, on every computer you use this workspace on. Words and pictures are masked before they leave the device."
        : "Needs Share usage and errors."}
      checked={on}
      disabled={!usage}
      onCheckedChange={(next) => void choose(next ? "yes" : "no")}
    />
  ) : null;
}
