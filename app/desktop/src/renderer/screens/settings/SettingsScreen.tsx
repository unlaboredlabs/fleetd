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
import { Suspense, useEffect } from "react";
import { YOU_PAGES } from "../../../shared/settingsPages";
import { preloadable } from "../../ui";
import { General } from "./General";
import { DetailHost } from "./ListDetail";
import { Part, ProjectFrame } from "./Frames";
import { PageHead, SettingsSection, useProjects } from "./parts";
import { revealNext } from "./reveal";
import { parseHash, toHash } from "../shell/routes";
import { isEveryBot, isHubTab, isProjectTab, pageOf, projectFor, replaceHash, useSettingsRoute } from "./route";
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
const Instructions = preloadable(() => import("./Instructions").then((m) => m.Instructions));
const Automations = preloadable(() => import("../automations").then((m) => m.Automations));
const Prompts = preloadable(() => import("./Prompts").then((m) => m.Prompts));

/**
 * Loads a bot's page (Settings › Bots › <bot>), with Settings once the app has painted (preloadScreens): its first open
 * never waits on its code. A page whose code is still loading shows its placeholder, and React then holds the page
 * back until 300 ms after the placeholder showed, however soon the code is there.
 */
export const preloadBotPage = (): Promise<unknown> => ProjectSettings.preload();

/** Preloads the chunk(s) for a Settings sidebar entry on hover or focus so clicking it never suspends. */
export const preloadSettingsTab = (key: string): Promise<void> => {
  const ignore = () => undefined;
  // Every bot's old tabs are All bots' foot now.
  if (key === "hub.agents" || key === "hub.tools" || key === "hub.instructions") return preloadSettingsTab("projects");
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
    case "instructions":
      return Instructions.preload().then(ignore, ignore);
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
    preloadSettingsTab("instructions"),
    preloadSettingsTab("automations"),
    preloadSettingsTab("project-vault"),
    preloadSettingsTab("prompts"),
    ProjectSettings.preload().catch(() => undefined),
    HubPage.preload()
      .then(() => import("../admin/HubPages"))
      .then((m) => m.preloadAllHubTabs())
      .catch(() => undefined),
  ]).then(() => undefined);

const PageFallback = <div className={s.scroll} aria-busy="true" />;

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
  // Every bot's old addresses (a Workspace page once) are All bots' now: its own address takes their place, and the
  // reveal above lands on What every bot gets, or the part of it they name.
  useEffect(() => {
    if (!isEveryBot(route.tab)) return;
    const here = parseHash(window.location.hash);
    if (here.id === "settings") replaceHash(toHash({ id: "settings", tab: "projects", ...(here.at === undefined ? {} : { at: here.at }) }));
  }, [route.tab]);
  // Only Bots itself is the list: a link to a part of a bot's page (its Agents tab once) with no bot opens the last one.
  const list = (route.tab === "projects" && route.for === null) || isEveryBot(route.tab);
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
      <Suspense fallback={PageFallback}>
        {list ? (
          <ProjectList />
        ) : tab !== "prompts" && isProjectTab(tab) && project !== null ? (
          <ProjectFrame project={project} tab={tab}>
            {hosted}
          </ProjectFrame>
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
        <SettingsSection>
          <YourName />
        </SettingsSection>
        <CloudAccountSettings />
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
