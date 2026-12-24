// The companies whose models a workspace's agents think with, as Settings › AI & models and `fleetd init` name them.
import type { KnownModelProvider } from "./contracts";

export type Company = "claude" | KnownModelProvider;

/** Each company by name (`listed`: its row in a list, by the name people know it by), its sign-in, where its keys are made. */
export const COMPANY: Record<Company, { name: string; listed?: string; signIn: string; keysAt: string; keysUrl: string; keyHint: string }> = {
  claude: { name: "Claude", signIn: "Sign in with Claude", keysAt: "the Claude Console", keysUrl: "https://console.anthropic.com/settings/keys", keyHint: "sk-ant-api03-…" },
  google: { name: "Google Antigravity", signIn: "Sign in with Google", keysAt: "Google AI Studio", keysUrl: "https://aistudio.google.com/apikey", keyHint: "AIza…" },
  xai: { name: "Grok Build", signIn: "Sign in with Grok", keysAt: "the xAI Console", keysUrl: "https://console.x.ai/team/default/api-keys", keyHint: "xai-…" },
  openai: { name: "OpenAI", listed: "OpenAI (ChatGPT)", signIn: "Sign in with ChatGPT", keysAt: "OpenAI's platform", keysUrl: "https://platform.openai.com/api-keys", keyHint: "sk-…" },
};
