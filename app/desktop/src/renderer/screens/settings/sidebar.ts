// The labels search uses include old routes. Only the pages in settingsSections appear in the sidebar.
import type { SettingsTab } from "../shell/routes";
import { BOT_DEFAULTS, type PROJECT_TABS } from "../../../shared/settingsPages";

export const PAGE_LABEL = {
  general: "General",
  accounts: "Account",
  ai: "AI & models",
  vault: "Vault",
  "your-memory": "Memory",
  devices: "Your devices",
  hubs: "Workspaces",
  projects: "Bots",
  rules: "Rules & access",
  agents: "Agents",
  "bot-memory": "Memory",
  automations: "Automations",
  prompts: "Built-in prompts",
  "project-vault": "Vault",
  "hub.people": "People",
  "hub.usage": "Usage",
  "hub.machines": "Machines",
  "hub.providers": "AI",
  "hub.github": "Connections",
  "hub.billing": "Billing",
  "hub.signin": "Sign-in",
  "hub.browser": "Route browser traffic",
  "hub.audit": "Audit log",
  "hub.share": "Share links",
  "hub.updates": "Updates",
  "hub.agents": BOT_DEFAULTS,
  "hub.profiles": "Models",
  "hub.tools": "Workspace-wide skills",
  "hub.prompts": "Built-in prompts",
  "hub.accounts": "Workspace accounts",
  "hub.vault": "Vault",
  "hub.setup": "Setup guide",
} as const satisfies Record<SettingsTab, string>;

/** `member`: on a workspace, whatever their role; People is every member's to read. */
export function settingsSections(administers: boolean, vault: boolean, billing: boolean, member = false) {
  const sections: { title: string; pages: SettingsTab[] }[] = [
    { title: "Personal", pages: ["general", "accounts", "your-memory"] },
    { title: "Bots & AI", pages: ["projects", "ai"] },
  ];
  const workspace: SettingsTab[] = administers ? ["hub.people", "hub.github", "hub.machines"] : member ? ["hub.people"] : [];
  if (vault) workspace.push("vault");
  if (workspace.length > 0) sections.push({ title: "Workspace", pages: workspace });
  if (administers) {
    sections.push({ title: "Administration", pages: billing ? ["hub.usage", "hub.billing", "hub.audit"] : ["hub.usage", "hub.audit"] });
  }
  return sections;
}

export const botPageLabel = (key: typeof PROJECT_TABS[number]): string => key === "projects" ? "General" : PAGE_LABEL[key];
