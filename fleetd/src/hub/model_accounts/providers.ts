// The model providers beside Claude that a person signs in to with their own subscription, each run by the same rules
// as Claude (index.ts): what they are called, the workspace's key for them, and which models they run. A provider is
// one entry here, its node's sign-in (node/actions/model_signin.ts) and its row in the app's Settings.
import type { ClaudeHubApi, ModelProvider } from "../../shared/contracts.ts";
import { agyModel } from "../../node/runner/antigravity_spec.ts";
import type { ClaudeAccountStore } from "../claude_accounts/index.ts";
import { GOOGLE_WORDS, type SetupWords } from "../claude_accounts/setup.ts";

export type Provider = {
  name: ModelProvider;
  /** As a person reads it: "Google Antigravity". */
  title: string;
  words: SetupWords;
  /** The workspace's key for it, once an admin saved one. */
  hubKey: (claude: ClaudeAccountStore) => ClaudeHubApi | undefined;
  /** Whether it runs `model`. */
  runs: (model: string) => boolean;
};

export const PROVIDERS: readonly Provider[] = [
  {
    name: "google",
    title: "Google Antigravity",
    words: GOOGLE_WORDS,
    hubKey: (claude) => claude.geminiKey(),
    runs: (model) => agyModel(model) !== undefined,
  },
];

/** The provider named `name`, if this hub knows it. */
export const providerFor = (name: unknown): Provider | undefined => PROVIDERS.find((p) => p.name === name);

/** The provider beside Claude that runs `model`; undefined for Claude's models. */
export const providerOf = (model: string | undefined): Provider | undefined =>
  model === undefined ? undefined : PROVIDERS.find((p) => p.runs(model));
