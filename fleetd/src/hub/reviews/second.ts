// Model family labels for usage and historical reviews. Never used to assign a reviewer.
/** Known AI companies fleetd runs council lanes on. */
export type CouncilCompany = "claude" | "google" | "openai" | "xai";

/** Plain company display names shown on the PR page, chips and Usage ("Claude", "Google Antigravity", "OpenAI"). */
export const COMPANY_DISPLAY: Readonly<Record<CouncilCompany, "Claude" | "Google Antigravity" | "OpenAI" | "Grok Build">> = {
  claude: "Claude",
  google: "Google Antigravity",
  openai: "OpenAI",
  xai: "Grok Build",
};

/**
 * The model family (company) a model belongs to: Claude models (including one run via Antigravity, e.g.
 * `antigravity/claude-opus-5-5`) group under `"claude"`, OpenAI's (`gpt-*`, `openai/*`) under `"openai"`, and Google's
 * (`gemini-*`, `antigravity/*`) under `"google"`.
 */
export function familyOf(model: string): CouncilCompany {
  const m = model.toLowerCase();
  if (/^(grok-|xai\/)/u.test(m)) return "xai";
  if (m.includes("claude")) return "claude";
  if (/^(gpt-|openai\/)/u.test(m)) return "openai";
  if (/^(gemini-|antigravity\/)/u.test(m) || m.includes("gemini")) return "google";
  return "claude";
}
