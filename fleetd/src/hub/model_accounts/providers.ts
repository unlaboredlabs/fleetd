// The model providers beside Claude that a person signs in to with their own subscription (Google's for Antigravity,
// OpenAI's for Codex), each run by the same rules as Claude (index.ts): what they are called, the workspace's key for
// them, and which models they run. A provider is one entry here, its node's sign-in (node/actions/model_signin.ts) and
// its row in the app's Settings.
import { isConnectionModel } from "../../shared/connections.ts";
import type { ClaudeHubApi, ModelProvider } from "../../shared/contracts.ts";
import { agyModel } from "../../node/runner/antigravity_spec.ts";
import { grokModel } from "../../node/runner/grok_spec.ts";
import { codexModel } from "../../node/runner/codex_auth.ts";
import type { ClaudeAccountStore } from "../claude_accounts/index.ts";
import { GOOGLE_WORDS, OPENAI_WORDS, XAI_WORDS, type SetupWords } from "../claude_accounts/setup.ts";
import { CAP_MODEL_ACCOUNTS, CAP_CODEX, CAP_GROK_SIGNIN } from "../../shared/node_link.ts";

export type Provider = {
  name: ModelProvider;
  /** As a person reads it: "Google Antigravity". */
  title: string;
  words: SetupWords;
  /** The workspace's key for it, once an admin saved one. */
  hubKey: (claude: ClaudeAccountStore) => ClaudeHubApi | undefined;
  /** Whether it runs `model`. */
  runs: (model: string) => boolean;
  /** The app's button that starts a sign-in: "Sign in with Google". */
  signIn: string;
  /** What the person pastes back to finish it, mid-sentence: "the code the page shows". */
  code: string;
  /** What a machine must say it can do to be brought a person's sign-in, and to seal it for another. */
  spreadsWith: string;
  /** The sign-in changes as it is used and only the workspace renews it (./renew.ts): ChatGPT's, whose renewal token
   * works once, so two machines renewing their copies would each break the other's. */
  renews: boolean;
};

export const PROVIDERS: readonly Provider[] = [
  {
    name: "google",
    title: "Google Antigravity",
    words: GOOGLE_WORDS,
    hubKey: (claude) => claude.geminiKey(),
    runs: (model) => agyModel(model) !== undefined,
    signIn: "Sign in with Google",
    code: "the code the page shows",
    spreadsWith: CAP_MODEL_ACCOUNTS,
    renews: false,
  },
  {
    name: "openai",
    title: "OpenAI",
    words: OPENAI_WORDS,
    hubKey: (claude) => claude.openaiKey(),
    runs: (model) => codexModel(model) !== undefined,
    signIn: "Sign in with ChatGPT",
    code: "the whole address your browser ends on (it starts http://127.0.0.1:1455 or http://localhost:1455 and doesn't load)",
    spreadsWith: CAP_CODEX,
    renews: true,
  },
  {
    name: "xai",
    title: "Grok Build",
    words: XAI_WORDS,
    hubKey: (claude) => claude.xaiKey(),
    runs: (model) => grokModel(model) !== undefined,
    signIn: "Sign in with your Grok subscription",
    code: 'code "finish" to check for approval',
    spreadsWith: CAP_GROK_SIGNIN,
    renews: true,
  },
];

/** The provider named `name`, if this hub knows it. */
export const providerFor = (name: unknown): Provider | undefined => PROVIDERS.find((p) => p.name === name);

/** The provider beside Claude that runs `model`; undefined for Claude's models. */
export const providerOf = (model: string | undefined): Provider | undefined =>
  model === undefined ? undefined : PROVIDERS.find((p) => p.runs(model));

/** Whether `model` runs on something else than Claude: another provider's sign-in or key, or an added endpoint's key. */
export const offClaude = (model: string | undefined): boolean => model !== undefined && (isConnectionModel(model) || providerOf(model) !== undefined);
