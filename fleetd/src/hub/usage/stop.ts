// A model provider's refusal that only a person can end: a key with no credit left, a key it no longer takes, a
// sign-in that ended. Everything that shows a bot stopped says it from here (its chat, its line in the list, its row
// for other bots, its agents' wait), and fleetd cloud imports it for the same words. Pure.
import type { ModelStop } from "../../shared/contracts.ts";
import { AI_SETTINGS } from "../../shared/settings_path.ts";

const NAME: Record<string, string> = { claude: "Claude", openai: "OpenAI", google: "Gemini", xai: "xAI" };
const SIGN_IN: Record<string, string> = { claude: "Claude", openai: "ChatGPT", google: "Google", xai: "Grok" };
/** Where each provider sells credit: its key's own site. */
const CONSOLE: Record<string, string> = {
  claude: "the Anthropic Console (Billing)",
  openai: "OpenAI's platform (Settings › Billing)",
  google: "Google AI Studio (Billing)",
  xai: "the xAI Console (Billing)",
};

/** No credit left on a prepaid key. A subscription's own usage credits come back by themselves, and Google's free tier
 * says "exceeded your current quota" of a limit that resets: neither is here. */
const NO_CREDIT = /credit balance is too low|\bout of credits?\b|\bno credits? left\b|insufficient[_ ](?:quota|credit|balance|funds?)|billing_hard_limit|payment required/iu;
const OVER_QUOTA = /exceeded your current quota/iu;
const SPENT = /spend_limit|SpendLimitExceeded|(?:its|your) spending limit/iu;

/** The provider a login is of: the account's own (`openai:hub`, `@k3f9x2ab:local`), else the model's. */
function providerOf(model: string | undefined, account: string | undefined): string {
  const at = account?.indexOf(":") ?? -1;
  if (account !== undefined && at > 0) return account.slice(0, at);
  if (account !== undefined || model === undefined) return "claude";
  if (model.startsWith("@")) return model.split("/")[0] as string;
  return /^gemini/iu.test(model) ? "google" : /^(?:gpt|o\d|codex)/iu.test(model) ? "openai" : /^grok/iu.test(model) ? "xai" : "claude";
}

/**
 * The stop behind a run's failure, or undefined when it isn't one: a limit that resets, a provider that doesn't answer
 * and a request it won't take end by themselves or aren't the account's. `account` is the key of the login it ran on
 * (`hub`, `openai:p_…`; none: the machine's own Claude login), `resets` whether the refusal named a time it ends.
 */
export function accountStop(errorClass: string | undefined, message: string | undefined, model?: string, account?: string, resets = false): ModelStop | undefined {
  const said = message ?? "";
  const provider = providerOf(model, account);
  const name = NAME[provider] ?? "The endpoint's";
  const owner = account?.slice(account.indexOf(":") + 1);
  const person = owner?.startsWith("p_") === true;
  if (errorClass === "auth" || errorClass === "signed_out") {
    // The machine's own login may be either: its words tell.
    const key = provider.startsWith("@") || owner === "hub" || (!person && /api[ _-]?key/iu.test(said));
    return key ? { why: "key", provider, line: `${name} key was refused` } : { why: "signed_out", provider, line: `${SIGN_IN[provider] ?? name} sign-in ended` };
  }
  if (person || resets || (errorClass !== undefined && !["usage_limit", "invalid_request", "other", ""].includes(errorClass))) return undefined;
  if (SPENT.test(said)) return { why: "credit", provider, line: `${name} key reached its spending limit` };
  if (NO_CREDIT.test(said) || (provider !== "google" && OVER_QUOTA.test(said))) return { why: "credit", provider, line: `${name} key is out of credit` };
  return undefined;
}

/** What a queued agent waits on, and what the usage layer says holds the login. */
export const stopWait = (stop: ModelStop): string => `${stop.line}. It goes on by itself once that is fixed`;

/** What a key's or sign-in's row in Settings says of a stop, as its last Test: what is wrong and what ends it. */
export function stopTest(stop: ModelStop): string {
  if (stop.why === "signed_out") return `${stop.line}: sign in again`;
  if (stop.why === "key") return `${stop.line}: it may be revoked or mistyped. Copy it again from its provider and save it`;
  return `${stop.line}. ${stop.line.includes("spending limit") ? "Raise it" : "Add credit"} in ${CONSOLE[stop.provider] ?? "its provider's billing page"}`;
}

/** The chat's whole sentence for a stop: what is wrong, the ways out, and that nothing is left to send. `workspace`:
 * the login is the workspace's key, which an admin changes. */
export function stopLine(stop: ModelStop, workspace: boolean): string {
  const again = "The bot goes on by itself once that's done.";
  const name = NAME[stop.provider] ?? "endpoint's";
  const whose = workspace ? `The workspace's ${name} key` : NAME[stop.provider] ? `The ${name} key this bot runs on` : "The key of the endpoint this bot runs on";
  if (stop.why === "credit") {
    const spent = stop.line.includes("spending limit");
    const pay = `${spent ? "Raise it" : "Add credit"} in ${CONSOLE[stop.provider] ?? "its provider's billing page"}, or use another key or model in ${AI_SETTINGS}.`;
    return `${whose} ${spent ? "reached its spending limit" : "is out of credit"}. ${pay} ${again}`;
  }
  if (stop.why === "key") return `${whose} was refused: it may be revoked or mistyped. ${workspace ? "An admin puts in" : "Put in"} another one in ${AI_SETTINGS}. ${again}`;
  return `The ${SIGN_IN[stop.provider] ?? "model"} sign-in this bot runs on ended. Sign in again in ${AI_SETTINGS}. ${again}`;
}
