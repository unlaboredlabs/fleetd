import type { ReactNode } from "react";
import { Tab, TabList, Tabs } from "../../ui";
import { useData, useHub } from "../../src/data/react";
import { HUB_PAGES } from "../../../shared/settingsPages";
import { useBillingShown } from "../admin/billingQuery";
import { useSettledAdministers } from "../admin/role";
import { navigate } from "../shell/navigation";
import { PageFrame } from "./parts";
import { isEveryBot, pageOf, type Tab as SettingsTab } from "./route";
import { PAGE_LABEL, useReveal } from "./search";
import { vaultServed } from "./vaultModel";
import s from "./settings.module.css";

type Section = {
  first: SettingsTab;
  title: string;
  tabs: SettingsTab[];
};

export function useSections() {
  const administers = useSettledAdministers();
  const vault = useData((state) => vaultServed(state.features));
  const billing = useBillingShown(administers);
  const sections: Section[] = [
    { first: "general", title: "Preferences", tabs: ["general", "accounts", "your-memory"] },
    { first: "projects", title: "Bots", tabs: ["projects", "hub.prompts"] },
    { first: "ai", title: "AI & models", tabs: ["ai"] },
  ];
  const workspace: SettingsTab[] = administers ? ["hub.people", "hub.github", "hub.machines"] : [];
  if (vault) workspace.push("vault");
  if (workspace[0]) sections.push({ first: workspace[0], title: administers ? "Workspace" : PAGE_LABEL.vault, tabs: workspace });
  if (administers) {
    sections.push({
      first: "hub.usage",
      title: billing ? HUB_PAGES.usage : "Usage & logs",
      tabs: billing ? ["hub.usage", "hub.billing", "hub.audit"] : ["hub.usage", "hub.audit"],
    });
  }
  return { sections, administers, vault, billing };
}

export const sectionTab = (tab: SettingsTab, billing: boolean): SettingsTab =>
  tab === "hub.billing" && !billing ? "hub.usage" : isEveryBot(tab) ? "projects" : pageOf(tab);

export function SectionFrame({ tab, children }: { tab: SettingsTab; children: ReactNode }) {
  const { id } = useHub();
  const { sections, billing } = useSections();
  const current = sectionTab(tab, billing);
  const section = sections.find((item) => item.tabs.includes(current));
  if (section === undefined || section.first === "projects") return <>{children}</>;
  const { title, tabs } = section;
  return (
    <PageFrame.Provider value={{
      title,
      tabs: tabs.length > 1 ? (
        <PageTabs label={title} tabs={tabs} current={current} onOpen={(next) => navigate({ id: "settings", tab: next, at: id })} />
      ) : null,
    }}>
      {children}
    </PageFrame.Provider>
  );
}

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
