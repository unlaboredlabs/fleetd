// The panel's tab ids alone, with no icons or pane loaders: routes.ts (which the web app's entry imports before the
// app runs) reads only these, so neither the sign-in gate nor the first chat's chunk graph reaches the side panel.
export const PANEL_TAB_IDS = [
  "agents",
  "sessions",
  "prs",
  "train",
  "checklist",
  "artifacts",
  "pinned",
  "phone",
  "activity",
  "decisions",
  "asked",
  "skills",
] as const;

export type PanelTab = (typeof PANEL_TAB_IDS)[number];

const SET: ReadonlySet<string> = new Set(PANEL_TAB_IDS);

export const isPanelTab = (value: unknown): value is PanelTab => typeof value === "string" && SET.has(value);
