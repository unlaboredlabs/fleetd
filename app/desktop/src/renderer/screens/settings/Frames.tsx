// The pages Settings gathers in sets, under tabs in the content pane, so the sidebar stays one flat list: a bot's
// three (Bot, Instructions & memory, Automations), opened from Settings › Bots with a way back to it in the window's
// top row (its vault, opened from the Bot tab's Environment variables, sits under the Bot tab), and Workspace › Usage & billing's two (Usage, Billing). And Part, for what was a
// page once and is now a part of another.
import type { ReactNode } from "react";
import { Tab, TabList, Tabs } from "../../ui";
import { useHub } from "../../src/data/react";
import { navigate } from "../shell/navigation";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { PageFrame, scopeName, useProjects } from "./parts";
import { parseScope } from "./editor";
import { HUB_PAGES } from "../../../shared/settingsPages";
import { formatRoute, PROJECT_TABS, USAGE_TABS, type Tab as SettingsTab } from "./route";
import { PAGE_LABEL, useReveal } from "./search";
import s from "./settings.module.css";

/** A set's pages as tabs above the page; picking one opens it. */
function PageTabs({ label, tabs, current, onOpen }: { label: string; tabs: ReadonlyArray<SettingsTab>; current: SettingsTab; onOpen: (tab: SettingsTab) => void }) {
  return (
    <Tabs value={current} activationMode="manual" onValueChange={(v) => onOpen(tabs.find((t) => t === v) ?? current)} className={s.pageTabs}>
      <TabList aria-label={label} className={s.pageTabList}>
        {tabs.map((t) => (
          <Tab key={t} value={t} className={s.pageTab}>
            {PAGE_LABEL[t]}
          </Tab>
        ))}
      </TabList>
    </Tabs>
  );
}

/** One project's pages: its name in the top row with the way back to Projects, its pages as tabs. */
export function ProjectFrame({ project, tab, children }: { project: string; tab: SettingsTab; children: ReactNode }) {
  const projects = useProjects();
  const [machineId = "", projectId = ""] = project.split("/");
  const summary = projects?.find((p) => p.machineId === machineId && p.projectId === projectId);
  return (
    <PageFrame.Provider
      value={{
        title: scopeName(parseScope(project), projects),
        ...(summary === undefined ? {} : { icon: <ProjectAvatar project={summary} size={28} /> }),
        tabs: <PageTabs label="Bot" tabs={PROJECT_TABS} current={PROJECT_TABS.includes(tab) ? tab : "projects"} onOpen={(t) => (window.location.hash = formatRoute({ tab: t, for: project }))} />,
      }}
    >
      {children}
    </PageFrame.Provider>
  );
}

/** Usage & billing: Usage, and Billing beside it on a fleetd cloud workspace that has it (`billing`). */
export function UsageFrame({ tab, billing, children }: { tab: SettingsTab; billing: boolean; children: ReactNode }) {
  const { id } = useHub();
  if (!billing) return <>{children}</>;
  return (
    <PageFrame.Provider value={{ title: HUB_PAGES.usage, tabs: <PageTabs label={HUB_PAGES.usage} tabs={USAGE_TABS} current={tab} onOpen={(t) => navigate({ id: "settings", tab: t, at: id })} /> }}>
      {children}
    </PageFrame.Provider>
  );
}

/**
 * What was a page of its own and is now a part of another (route.ts): its sections as one place, which a link to its
 * old tab, or a search for it, scrolls to. It keeps the old page's `data-screen`, for the tests and the QA screens.
 */
export function Part({ reveal, screen, children }: { reveal: string; screen: string; children: ReactNode }) {
  const ref = useReveal<HTMLDivElement>(reveal, true);
  return (
    <div ref={ref} className={s.part} tabIndex={-1} data-screen={screen}>
      {children}
    </div>
  );
}
