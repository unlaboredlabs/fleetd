import { Suspense, useEffect, useState } from "react";
import { YOU_PAGES } from "../../../shared/settingsPages";
import { onWeb } from "../../src/web";
import { preloadable } from "../../ui";
import type { DirectoryState } from "./ProjectList";
import { General } from "./General";
import { DetailHost } from "./ListDetail";
import { Part } from "./Frames";
import { PageFrame, PageHead, PageLoading, SettingsSection, useProjects } from "./parts";
import { PAGE_LABEL } from "./search";
import { revealNext } from "./reveal";
import { navigate } from "../shell/navigation";
import { isEveryBot, isHubTab, isProjectTab, pageOf, projectFor, useSettingsRoute } from "./route";
import s from "./settings.module.css";

// General stays eager (it is what ⌘, opens on); every other page loads on demand and preloads on sidebar hover/focus.
const HubPage = preloadable(() => import("../admin/HubPages").then((m) => m.HubPage));
const AiPage = preloadable(() => import("./Ai").then((m) => m.AiPage));
const PersonalPlans = preloadable(() => import("./Ai").then((m) => m.PersonalPlans));
const YourName = preloadable(() => import("./Name").then((m) => m.YourName));
const GithubSettings = preloadable(() => import("./Github").then((m) => m.GithubSettings));
const OnePasswordSettings = preloadable(() => import("./OnePassword").then((m) => m.OnePasswordSettings));
const TeamVault = preloadable(() => import("./Vault").then((m) => m.TeamVault));
const ProjectVault = preloadable(() => import("./Vault").then((m) => m.ProjectVault));
const YourMemory = preloadable(() => import("./Memory").then((m) => m.YourMemory));
const ImportMemory = preloadable(() => import("./ImportMemory").then((m) => m.ImportMemory));
const CloudAccountSettings = preloadable(() => import("./CloudAccount").then((m) => m.CloudAccountSettings));
const HubsSettings = preloadable(() => import("./Hubs").then((m) => m.HubsSettings));
const DevicesSettings = preloadable(() => import("./Devices").then((m) => m.DevicesSettings));
const ProjectList = preloadable(() => import("./ProjectList").then((m) => m.ProjectList));
const ProjectSettings = preloadable(() => import("./Projects").then((m) => m.ProjectSettings));
const BotMemory = preloadable(() => import("./BotMemory").then((m) => m.BotMemory));
const Automations = preloadable(() => import("../automations").then((m) => m.Automations));
const Prompts = preloadable(() => import("./Prompts").then((m) => m.Prompts));

/**
 * Loads bot details and, on desktop, the Bots and Machines lists with Settings once the app has painted (preloadScreens).
 * A page whose code is still loading shows its placeholder, and React then holds the page
 * back until 300 ms after the placeholder showed, however soon the code is there.
 */
export const preloadCommonSettings = (): Promise<unknown> =>
  onWeb() ? ProjectSettings.preload() : Promise.all([ProjectSettings.preload(), ProjectList.preload(), preloadSettingsTab("hub.machines")]);

/** Preloads the chunk(s) for a Settings sidebar entry on hover or focus so clicking it never suspends. */
export const preloadSettingsTab = (key: string): Promise<void> => {
  const ignore = () => undefined;
  if (key === "hub.agents" || key === "hub.tools") return preloadSettingsTab("projects");
  if (key.startsWith("hub.")) {
    return HubPage.preload()
      .then(() => import("../admin/HubPages"))
      .then((m) => m.preloadHubTab(key))
      .then(ignore, ignore);
  }
  switch (key) {
    case "accounts":
    case "hubs":
      return Promise.all([
        YourName.preload(),
        PersonalPlans.preload(),
        CloudAccountSettings.preload(),
        GithubSettings.preload(),
        OnePasswordSettings.preload(),
        HubsSettings.preload(),
        DevicesSettings.preload(),
      ]).then(ignore, ignore);
    case "ai":
      return AiPage.preload().then(ignore, ignore);
    case "vault":
      return TeamVault.preload().then(ignore, ignore);
    case "your-memory":
      return Promise.all([YourMemory.preload(), ImportMemory.preload()]).then(ignore, ignore);
    case "projects":
      return ProjectList.preload()
        .then(() => import("./ProjectList"))
        .then((m) => m.preloadEveryBot())
        .then(ignore, ignore);
    case "rules":
      return ProjectSettings.preload().then(ignore, ignore);
    case "bot-memory":
      return BotMemory.preload().then(ignore, ignore);
    case "automations":
      return Automations.preload().then(ignore, ignore);
    case "project-vault":
      return ProjectVault.preload().then(ignore, ignore);
    case "prompts":
      return Prompts.preload().then(ignore, ignore);
    default:
      return key.includes("/") ? ProjectSettings.preload().then(ignore, ignore) : Promise.resolve();
  }
};

/** Preloads every lazy Settings tab (for DOM tests that walk across tabs synchronously). */
export const preloadAllSettings = (): Promise<void> =>
  Promise.all([
    preloadSettingsTab("accounts"),
    preloadSettingsTab("ai"),
    preloadSettingsTab("vault"),
    preloadSettingsTab("your-memory"),
    preloadSettingsTab("hubs"),
    preloadSettingsTab("projects"),
    preloadSettingsTab("bot-memory"),
    preloadSettingsTab("automations"),
    preloadSettingsTab("project-vault"),
    preloadSettingsTab("prompts"),
    ProjectSettings.preload().catch(() => undefined),
    HubPage.preload()
      .then(() => import("../admin/HubPages"))
      .then((m) => m.preloadAllHubTabs())
      .catch(() => undefined),
  ]).then(() => undefined);

export function SettingsScreen() {
  const route = useSettingsRoute();
  const [directory, remember] = useState<DirectoryState>({ query: "", top: 0 });
  const projects = useProjects();
  const tab = pageOf(route.tab);
  // A link to what was a page once (Your devices, Hub › Machines › Updates, Every project › Agents) lands on its part.
  useEffect(() => {
    if (route.tab !== tab) revealNext(route.tab);
  }, [route.tab, tab]);
  // Only Bots itself is the list: a link to a part of a bot's page (its Agents tab once) with no bot opens the last one.
  const defaults = isEveryBot(route.tab);
  const list = (route.tab === "projects" && route.for === null) || defaults;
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
      ) : tab === "projects" || tab === "rules" ? (
        <ProjectSettings key={project} route={r} />
      ) : tab === "bot-memory" ? (
        <BotMemory key={project} route={r} />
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
      <Suspense fallback={<PageLoading title={PAGE_LABEL[tab]} />}>
        {list ? (
          <DetailHost key={defaults ? "defaults" : "bots"}>
            <ProjectList state={directory} remember={remember} defaults={defaults} />
          </DetailHost>
        ) : tab === "project-vault" && project !== null ? (
          <PageFrame.Provider value={{ title: "Environment variables", back: {
            to: "General", onClick: () => navigate({ id: "settings", tab: "projects", for: project }),
          } }}>
            {hosted}
          </PageFrame.Provider>
        ) : (
          hosted
        )}
      </Suspense>
    </div>
  );
}

/**
 * You, as fleetd knows you: your name, your fleetd account, your AI plans, the GitHub and 1Password your own work uses,
 * the workspaces this app is on and the devices signed in as you. Workspaces & devices and Your devices
 * were pages of their own: a link to either lands on its part.
 */
function Account() {
  return (
    <div className={s.scroll} data-screen="settings.accounts">
      <div className={s.column}>
        <PageHead title={YOU_PAGES.accounts} />
        <SettingsSection title="Profile" part="profile">
          <YourName />
          <CloudAccountSettings />
        </SettingsSection>
        <PersonalPlans />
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
