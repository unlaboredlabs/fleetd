// Settings › You › General: your name (Name.tsx), Appearance (and on the Mac the see-through sidebar), Compact mode
// (agents/compact.ts) and time in the app, then Notifications (Notifications.tsx) and Version: the one status of
// updates (updates/model.ts), with this app's own update when it has one. Updating the hub and its machines is its
// owners' and admins'; a member reads where things stand. Last, About: fleetd's privacy policy, terms and support,
// each opened in the browser (shared/legal.ts).
import { useEffect, useState } from "react";
import { LEGAL_PAGES } from "../../../shared/legal";
import { knownVersion, versionLabel } from "../../../shared/updates";
import { useData, useHasData } from "../../src/data/react";
import { canSeeThrough, Segmented, Text, THEME_MODES, useSeeThrough, useTheme } from "../../ui";
import { useServes } from "../admin/role";
import { setCompact, useCompact } from "../agents/compact";
import { useUpdateStatus } from "../updates/hooks";
import { UpdateStatus } from "../updates/UpdateStatus";
import { YourName } from "./Name";
import { Notifications } from "./Notifications";
import { PageHead, SettingsList, SettingsListRow, SettingsRow, SettingsSection, SwitchRow } from "./parts";
import s from "./settings.module.css";
import { onWeb } from "../../src/web";

export function General() {
  const { mode, setMode } = useTheme();
  return (
    <div className={s.scroll} data-screen="settings.general">
      <div className={s.column}>
        <PageHead title="General" />
        <SettingsSection>
          <YourName />
          <SettingsRow
            reveal="general.appearance"
            title="Appearance"
            control={<Segmented label="Appearance" options={THEME_MODES} value={mode} onChange={setMode} />}
          />
          {/* Only where the sidebar can be see-through: the Mac desktop app. */}
          {canSeeThrough() ? <SeeThroughSetting /> : null}
          <CompactSetting />
          {/* App presence is the desktop app's: main reads the OS's idle time. */}
          {onWeb() ? null : <PresenceSetting />}
        </SettingsSection>
        <Notifications />
        <Versions />
        <About />
      </div>
    </div>
  );
}

/**
 * Which fleetd this is, for support and to check an update came through: this app's own version (the desktop app's),
 * and the workspace's, as it says in its ready frame. Then where updates stand, in the same words as Hub › Machines ›
 * Updates: an admin updates everything from either. On the web on fleetd cloud, no status: the team updates itself
 * and the page has no update of its own.
 */
function Versions() {
  const status = useUpdateStatus();
  const updates = useServes("hub_update");
  const has = useHasData();
  const app = onWeb() ? undefined : window.fleetd.version;
  const said = !onWeb() || updates;
  const own = app !== undefined && knownVersion(app);
  if (!said && !own && !has) return null;
  return (
    <SettingsSection title="Version" reveal="general.updates">
      {said ? <UpdateStatus status={status} /> : null}
      {own ? <VersionRow which="app" title="This app" version={app} /> : null}
      {has ? <WorkspaceVersion /> : null}
    </SettingsSection>
  );
}

/** The workspace's fleetd, as its ready frame says it; nothing from a workspace that hasn't said, or a local build. */
function WorkspaceVersion() {
  const version = useData((d) => (d.hub.phase === "live" ? d.hub.version : undefined));
  return version !== undefined && knownVersion(version) ? <VersionRow which="workspace" title="Workspace" version={version} /> : null;
}

/** "fleetd 0.9.63 · Nov 28", copyable, for support. */
function VersionRow({ which, title, version }: { which: string; title: string; version: string }) {
  return (
    <SettingsRow
      title={title}
      data={{ "data-version": which }}
      control={
        <Text size="sm" tone="quiet" tabular className={s.versionNumber}>
          {`fleetd ${versionLabel(version)}`}
        </Text>
      }
    />
  );
}

/** fleetd.sh's privacy policy, terms and support, in the system browser (the web app's new tab). */
function About() {
  return (
    <SettingsSection title="About" reveal="general.about">
      <SettingsList label="About fleetd">
        {LEGAL_PAGES.map((page) => (
          <SettingsListRow
            key={page.id}
            name={page.title}
            label={page.title}
            data={{ "data-legal": page.id }}
            open={{ onClick: () => void window.fleetd.openExternal(page.url) }}
            external
          />
        ))}
      </SettingsList>
    </SettingsSection>
  );
}

/** The see-through sidebar (ui/seeThrough.ts), kept on this device and applied at once. */
function SeeThroughSetting() {
  const { on, setOn } = useSeeThrough();
  // Search finds it by Appearance's words ("see-through sidebar"), and lands beside it: an option of its own would show
  // on the web too.
  return <SwitchRow title="See-through sidebar" checked={on} onCheckedChange={setOn} />;
}

/** Compact mode (agents/compact.ts): the Agents panel as a swarm of marks, kept on this device and applied at once. */
function CompactSetting() {
  const on = useCompact();
  return (
    <SwitchRow
      reveal="general.compact"
      title="Compact mode"
      hint="The Agents panel shows each agent as a small moving mark, its state in the mark's shape. Point at one for its title."
      checked={on}
      onCheckedChange={setCompact}
    />
  );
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
