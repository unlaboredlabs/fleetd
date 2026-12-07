// The model providers beside Claude that a person signs in to with their own subscription (Google's for Antigravity,
// OpenAI's for fx.sh), each run by the same rules as Claude (index.ts): what they are called, the workspace's key for
// them, and which models they run. A provider is one entry here, its node's sign-in (node/actions/model_signin.ts) and
// its row in the app's Settings.
import type { ClaudeHubApi, ModelProvider } from "../../shared/contracts.ts";
import { agyModel } from "../../node/runner/antigravity_spec.ts";
import { fxModel } from "../../node/runner/fx_spec.ts";
import type { ClaudeAccountStore } from "../claude_accounts/index.ts";
import { accountFromKey, GOOGLE_WORDS, OPENAI_WORDS, type SetupWords } from "../claude_accounts/setup.ts";
import { RUNNER_ID } from "../../shared/sandbox.ts";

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
  /** False when a sign-in must stay on the machine it was made on: ChatGPT's renewal token works once, so two machines
   * holding copies would each break the other's at the next renewal. The person then signs in on each machine their
   * work runs on, each its own sign-in (model_signin's machineId; the refusal on a machine without one says so). */
  spreads: boolean;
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
    spreads: true,
  },
  {
    name: "openai",
    title: "OpenAI",
    words: OPENAI_WORDS,
    hubKey: (claude) => claude.openaiKey(),
    runs: (model) => fxModel(model) !== undefined,
    signIn: "Sign in with ChatGPT",
    code: "the whole address your browser ends on (it starts http://localhost:1455 and doesn't load)",
    spreads: false,
  },
];

/** The provider named `name`, if this hub knows it. */
export const providerFor = (name: unknown): Provider | undefined => PROVIDERS.find((p) => p.name === name);

/** The provider beside Claude that runs `model`; undefined for Claude's models. */
export const providerOf = (model: string | undefined): Provider | undefined =>
  model === undefined ? undefined : PROVIDERS.find((p) => p.runs(model));

/** How a person makes their refused sign-in again where it ran: for a provider whose sign-ins are made on each machine
 * for itself (OpenAI's), the thread's account (`key`, as thread_accounts keeps it: `openai:p_…`) a person's, on one of
 * the workspace's machines. Undefined otherwise; on fleetd's computers (RUNNER_ID) Sign in again makes it there. */
export function signInAgainOn(key: string | undefined, machineId: string): string | undefined {
  const [, name, account] = /^([a-z]+):(.+)$/.exec(key ?? "") ?? [];
  const words = providerFor(name)?.words.signInAgainOn;
  if (words === undefined || machineId === RUNNER_ID || accountFromKey(account ?? "")?.kind !== "person") return undefined;
  return words(machineId);
}
