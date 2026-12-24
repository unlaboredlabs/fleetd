import { settingsSections } from "./sidebar";
import type { ReactNode } from "react";
import { useData } from "../../src/data/react";
import { useBillingShown } from "../admin/billingQuery";
import { useHubRole, useSettledAdministers } from "../admin/role";
import { isEveryBot, pageOf, type Tab as SettingsTab } from "./route";
import { useReveal } from "./search";
import { vaultServed } from "./vaultModel";
import s from "./settings.module.css";

export function useSections() {
  const administers = useSettledAdministers();
  const vault = useData((state) => vaultServed(state.features));
  const billing = useBillingShown(administers);
  const sections = settingsSections(administers, vault, billing, useHubRole().me !== undefined);
  return { sections, administers, vault, billing };
}

export const sectionTab = (tab: SettingsTab, billing: boolean): SettingsTab =>
  tab === "hub.billing" && !billing ? "hub.usage" : isEveryBot(tab) ? "projects" : pageOf(tab);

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
