// A new fleetd cloud team's first run on the phone, in place of No Chats Yet: what the team still needs before its
// first bot's lead can answer, each step ticked from the team's own state, so coming back lands on the same one. A
// phone sign-up skipped all of it before: the first message then waited forever on a team with no plan, or got a
// line about a machine's Claude sign-in that a cloud team doesn't have (launch-readiness F1626).
//   - where agents run, either one: a computer of the team's own, free (the join line to run on it, Add machine's,
//     with Tailscale's Connect beside it for a machine on a tailnet), or fleetd's computers on a plan or credits once
//     they are on for the team (Billing's own top line says what's wrong; on iOS, which sells nothing (D733), in
//     Billing's plain words, with no call to buy). A phone sign-up only ever saw "Choose a Plan" here, and read it as
//     having to pay;
//   - a provider, Anthropic, OpenAI or Google offered side by side: the workspace's key for one, or a sign-in to it;
//     a model endpoint added on the desktop counts too;
//   - a bot, which + starts.
// Only an owner or admin sees it, who can do each step; a member, or a self-hosted hub, sees No Chats Yet.
import { runnableEndpoint } from "../../desktop/src/shared/connections";
import type { AiChipCatalogOutput, AntigravityStatusOutput, ClaudeAccountsGetOutput, Machine, ModelAccountsGetOutput, OpenaiStatusOutput } from "../../desktop/src/shared/contracts";
import { googleConnected } from "./desktop";
import { billingOn, shownTopLine, type BillingState } from "./billing";
import type { KeptHub } from "./cloud/account";

export type FirstRunId = "where" | "provider" | "bot";

export interface FirstRunStep {
  readonly id: FirstRunId;
  readonly title: string;
  /** Why it's needed, while it isn't done. */
  readonly detail: string | undefined;
  readonly done: boolean;
}

/**
 * The first run shows on a cloud team with no bots yet, to an owner or admin; never on a team they were invited to. A
 * team paired with a code (Settings › Devices on the web), which no sign-in marked, is the cloud's when its hub leaves
 * tools out (shownHub), and shows it to its owner alone, as the desktop does.
 */
export const firstRunShown = (
  hub: Pick<KeptHub, "cloud" | "invited">,
  s: { readonly projects: Readonly<Record<string, unknown>> | undefined; readonly admin?: boolean | undefined; readonly leftOut?: readonly string[]; readonly meRole?: string | undefined },
): boolean =>
  (hub.cloud === true || ((s.leftOut?.length ?? 0) > 0 && s.meRole === "owner")) &&
  hub.invited !== true &&
  s.admin === true &&
  s.projects !== undefined &&
  Object.keys(s.projects).length === 0;

/** The providers the first run offers, as equals, in the desktop's order. */
export type ProviderId = "anthropic" | "openai" | "google";

/** Which providers the team's agents have a way into, and whether an added endpoint is one. */
export type ProvidersConnected = Readonly<Record<ProviderId | "endpoint", boolean>>;

/** What the hub said of each provider; undefined where it couldn't be read. */
export interface ProviderReads {
  readonly claude?: ClaudeAccountsGetOutput | undefined;
  readonly openai?: OpenaiStatusOutput | undefined;
  /** The person's own OpenAI sign-in. */
  readonly openaiMine?: ModelAccountsGetOutput | undefined;
  readonly google?: AntigravityStatusOutput | undefined;
  /** The models the pickers offer. */
  readonly catalog?: AiChipCatalogOutput | undefined;
}

/** Whether the team's agents have a way into Claude: its API key, or a teammate's subscription. */
export const claudeConnected = (accounts: ClaudeAccountsGetOutput | undefined): boolean =>
  accounts !== undefined && (accounts.hubApi !== undefined || (accounts.people ?? []).some((p) => p.subscription !== undefined) || accounts.me?.subscription !== undefined);

/** Each provider: Anthropic by its key or a subscription, OpenAI by the workspace's key or the person's sign-in, Google
 * by a key or a machine's sign-in; an added endpoint by a model of it the pickers offer. */
export const providersConnected = (r: ProviderReads): ProvidersConnected => ({
  anthropic: claudeConnected(r.claude),
  openai: r.openai?.teamKey !== undefined || r.openaiMine?.me?.subscription !== undefined,
  google: googleConnected(r.google) === "yes",
  endpoint: runnableEndpoint(r.catalog) !== undefined,
});

/** A computer of the team's own that joined and is on: neither the runner of fleetd's computers nor the agents' Mac. */
export const ownMachine = <M extends Pick<Machine, "status" | "runner" | "agentsMac">>(machines: ReadonlyArray<M>): M | undefined =>
  machines.find((m) => m.runner !== true && m.agentsMac !== true && m.status !== "offline");

/** fleetd's computers, beside the team's own machine while neither runs agents: Billing's line on a team they stopped for. */
export interface ComputersChoice {
  /** Why they stopped, on a team that had a plan or credits; none on a new one, which just hasn't picked. */
  readonly message: string | undefined;
  /** "Choose a Plan" on a phone that sells, else "Plan or Credits". */
  readonly title: string;
}

/** fleetd's computers as Where Agents Run offers them; null where they aren't on for the team, or already run its agents. */
export const computersChoice = (billing: BillingState | null | undefined, selling = true): ComputersChoice | null => {
  if (!billingOn(billing)) return null;
  const held = shownTopLine(billing!, selling);
  if (held === null) return null;
  return { message: billing!.held === "none" ? undefined : held.message, title: selling ? "Choose a Plan" : "Plan or Credits" };
};

/**
 * The steps, in order. `billing` null or off: a team whose bots run on its own machines, with nothing to buy. `selling`
 * false on a phone that sells nothing (`sells`). `machines`: the team's, live.
 */
export const firstRunSteps = (
  billing: BillingState | null | undefined,
  providers: ProvidersConnected,
  selling = true,
  machines: ReadonlyArray<Pick<Machine, "status" | "runner" | "agentsMac">> = [],
): FirstRunStep[] => {
  const steps: FirstRunStep[] = [];
  const computers = billingOn(billing) && shownTopLine(billing!, selling) === null;
  const where = computers || ownMachine(machines) !== undefined;
  steps.push({
    id: "where",
    title: "Where Agents Run",
    detail: where ? undefined : billingOn(billing) ? "Your own machine, free, or fleetd's computers." : "Your own machine: a Mac or Linux computer, free.",
    done: where,
  });
  const provider = providers.anthropic || providers.openai || providers.google || providers.endpoint;
  steps.push({ id: "provider", title: provider ? "Model connected" : "Connect a model", detail: provider ? undefined : "Anthropic, OpenAI or Google", done: provider });
  steps.push({ id: "bot", title: "Start a bot", detail: undefined, done: false });
  return steps;
};

/** The step to do next: the first not done. */
export const nextStep = (steps: readonly FirstRunStep[]): FirstRunId | undefined => steps.find((s) => !s.done)?.id;
