// Settings (⌘, or the app menu), one window in three groups (D211), its sidebar one flat list of pages. You: General
// (appearance, time in the app, notifications, the app's version), Account (your name, your fleetd account, the GitHub
// and 1Password your work uses, the workspaces this app is on and the devices signed in as you, with Pair a phone), AI
// (what agents think with: your plan, the workspace's keys), Memory (and Import memory) and Vault (the team's logins,
// cards and addresses, which every bot's agents use). Bots: the list of bots, each opening
// its Bot, Instructions & memory and Automations pages under tabs (Frames.tsx), its vault from its Environment
// variables, and its built-in prompts from the foot of its Instructions. Hub, for the hub's owners and admins only
// (admin/HubPages.tsx): what reaches every teammate's work. The route picks the page (#/settings/<tab>,
// #/settings/hub/<page>), and a tab that was a page once opens the page that holds it now, at its part (route.ts,
// which also has the links into one prompt). It shows in the sheet over the app (SettingsSheet.tsx), beside its index.
import { useEffect } from "react";
import { YOU_PAGES } from "../../../shared/settingsPages";
import { Automations } from "../automations";
import { HubPage } from "../admin/HubPages";
import { AiPage } from "./Ai";
import { DevicesSettings } from "./Devices";
import { General } from "./General";
import { GithubSettings } from "./Github";
import { HubsSettings } from "./Hubs";
import { CloudAccountSettings } from "./CloudAccount";
import { ImportMemory } from "./ImportMemory";
import { YourName } from "./Name";
import { DetailHost } from "./ListDetail";
import { Instructions } from "./Instructions";
import { YourMemory } from "./Memory";
import { OnePasswordSettings } from "./OnePassword";
import { Part, ProjectFrame } from "./Frames";
import { PageHead, SettingsSection, useProjects } from "./parts";
import { ProjectList } from "./ProjectList";
import { ProjectSettings } from "./Projects";
import { Prompts } from "./Prompts";
import { ProjectVault, TeamVault } from "./Vault";
import { revealNext } from "./reveal";
import { isHubTab, isProjectTab, pageOf, projectFor, useSettingsRoute } from "./route";
import s from "./settings.module.css";

export function SettingsScreen() {
  const route = useSettingsRoute();
  const projects = useProjects();
  // Projects without a project is the list; a project's pages are of the project opened from it (else the one shown
  // last, or the first). Each starts afresh on another, except its built-in prompts, a page of their own with the way
  // back to Instructions, which stays mounted so it can ask before a switch drops a draft.
  const tab = pageOf(route.tab);
  // A link to what was a page once (Your devices, Hub › Machines › Updates, Every project › Agents) lands on its part.
  useEffect(() => {
    if (route.tab !== tab) revealNext(route.tab);
  }, [route.tab, tab]);
  // Only Bots itself is the list: a link to a part of a bot's page (its Agents tab once) with no bot opens the last one.
  const list = route.tab === "projects" && route.for === null;
  const project = isProjectTab(tab) && !list ? projectFor(route, projects) : route.for;
  const r = { ...route, for: project };
  const page = (
    <>
      {isHubTab(tab) ? (
        <HubPage tab={tab} route={route} />
      ) : tab === "general" ? (
        <General />
      ) : tab === "accounts" ? (
        <Account />
      ) : tab === "ai" ? (
        <AiPage />
      ) : tab === "vault" ? (
        <TeamVault />
      ) : tab === "your-memory" ? (
        <YourMemoryPage />
      ) : tab === "projects" ? (
        <ProjectSettings key={project} route={r} />
      ) : tab === "instructions" ? (
        <Instructions key={project} route={r} />
      ) : tab === "automations" ? (
        <Automations key={project} route={r} />
      ) : tab === "project-vault" ? (
        <ProjectVault project={project} />
      ) : (
        <Prompts route={r} />
      )}
    </>
  );
  // Every page's lists open their items in the page's place (ListDetail.tsx): one host per page, fresh on each.
  const hosted = <DetailHost key={`${tab}/${project ?? ""}`}>{page}</DetailHost>;
  return (
    <div className={s.frame}>
      {list ? (
        <ProjectList />
      ) : tab !== "prompts" && isProjectTab(tab) && project !== null ? (
        <ProjectFrame project={project} tab={tab}>
          {hosted}
        </ProjectFrame>
      ) : (
        hosted
      )}
    </div>
  );
}

/**
 * You, as fleetd knows you: your name, your fleetd account, the GitHub and 1Password your own work uses (your AI plans
 * are on AI), the workspaces this app is on and the devices signed in as you. Workspaces & devices and Your devices
 * were pages of their own: a link to either lands on its part.
 */
function Account() {
  return (
    <div className={s.scroll} data-screen="settings.accounts">
      <div className={s.column}>
        <PageHead title={YOU_PAGES.accounts} />
        <SettingsSection>
          <YourName />
        </SettingsSection>
        <CloudAccountSettings />
        <SettingsSection title="Connected">
          <GithubSettings />
          <OnePasswordSettings />
        </SettingsSection>
        <Part reveal="hubs" screen="settings.hubs">
          <HubsSettings />
        </Part>
        <Part reveal="devices" screen="settings.devices">
          <DevicesSettings />
        </Part>
      </div>
    </div>
  );
}

/** What the leads remember about you: yours alone (D212), and Import memory from another assistant. */
function YourMemoryPage() {
  return (
    <div className={s.scroll} data-screen="settings.your-memory">
      <div className={s.column}>
        <PageHead title="Memory" />
        <YourMemory />
        <ImportMemory />
      </div>
    </div>
  );
}
