// Who pays for a person's work and who has a bot, in one plain sentence each, for the desktop, the web and the phone.
// The rule is the hub's (fleetd/src/hub/claude_accounts/setup.ts `runsOn`), the same for each model company: a person's
// work runs on their own sign-in first, then on the workspace's key when it is theirs to use, and waits with neither;
// nobody else's sign-in ever runs it. Work nobody asked for runs on the key, then the owner's sign-in, then a
// machine's own. An added endpoint's models run on its own key for everyone. fleetd's computers are paid apart, by the
// workspace's plan and credits, which never pay for a model.
import type { ClaudeRunsOn, HubRole } from "./contracts";
import { inviteWorkspace } from "./pairing";

export type Paid = "claude" | "google" | "openai" | "xai";

/** Each company as its row, its own sign-in and its key are named. `machine`: a machine's own sign-in runs it too. */
const NAMES: Readonly<Record<Paid, { row: string; signIn: string; key: string; machine: boolean }>> = {
  claude: { row: "Claude", signIn: "Claude", key: "Claude", machine: true },
  google: { row: "Google Antigravity", signIn: "Google", key: "Gemini", machine: true },
  openai: { row: "OpenAI", signIn: "ChatGPT", key: "OpenAI", machine: false },
  xai: { row: "Grok Build", signIn: "Grok", key: "xAI", machine: false },
};

const and = (names: readonly string[]): string => (names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`);
const s = (names: readonly unknown[]): string => (names.length === 1 ? "" : "s");

/** One company, as this person's work finds it. */
export interface PaidBy {
  readonly company: Paid;
  /** Anyone's way in counts: the workspace offers its models. */
  readonly connected: boolean;
  readonly runsOn: ClaudeRunsOn;
  readonly mayUseKey: boolean;
  readonly signedIn: boolean;
}

export interface YourWork {
  readonly companies: readonly PaidBy[];
  /** The added endpoints with a model on, by name. */
  readonly endpoints: readonly string[];
  /** What the bots here run on: a company, an added endpoint, or nothing connected. */
  readonly bots: Paid | "endpoint" | undefined;
  /** No machine of the workspace's own, so none has a sign-in of its own. */
  readonly noMachine: boolean;
  /** Its bots run on fleetd's computers. */
  readonly computers: boolean;
  /** One person has the workspace: its keys are theirs. */
  readonly solo: boolean;
}

/** Whether a refusal on `c` is worth saying on its own row: they have a way in, and it doesn't work now. */
export const brokenWay = (c: Pick<PaidBy, "runsOn" | "mayUseKey" | "signedIn">): boolean => c.runsOn.kind === "refused" && (c.signedIn || c.mayUseKey);

/** What this person's work runs on and so who pays, in one sentence; `waits` when it runs on nothing. */
export function yourWork(w: YourWork): { readonly text: string; readonly waits: boolean } {
  const lead = w.companies.find((c) => c.company === w.bots);
  if (lead?.runsOn.kind === "refused") {
    const { row } = NAMES[lead.company];
    return { text: brokenWay(lead) ? `Your work is waiting: see ${row} below.` : `Your work is waiting: sign in to ${row} below.`, waits: true };
  }
  const own = w.companies.filter((c) => c.runsOn.kind === "account" && c.runsOn.account.kind === "person");
  const then = own.filter((c) => c.mayUseKey);
  const keys = w.companies.filter((c) => then.includes(c) || (c.runsOn.kind === "account" && c.runsOn.account.kind === "hub"));
  const machines = w.noMachine ? [] : w.companies.filter((c) => c.runsOn.kind === "machine_login" && c.connected && NAMES[c.company].machine);
  const whose = w.solo ? "your" : "the workspace's";
  const mine = own.length === 0 ? [] : [`your own ${and(own.map((c) => NAMES[c.company].signIn))} sign-in${s(own)}`];
  const rest = [
    ...(keys.length === 0 ? [] : [`${whose} ${and(keys.map((c) => NAMES[c.company].key))} API key${s(keys)}`]),
    ...(w.endpoints.length === 0 ? [] : [`${whose} ${and(w.endpoints)} endpoint${s(w.endpoints)}`]),
    ...(machines.length === 0 ? [] : [`each machine's own ${and(machines.map((c) => NAMES[c.company].signIn))} sign-in`]),
  ];
  if (mine.length + rest.length === 0) return { text: "Your work is waiting: sign in or add an API key below.", waits: true };
  const on = then.length > 0 ? `${mine[0] ?? ""} first, then ${and(rest)}` : and([...mine, ...rest]);
  const pays = w.computers ? `, and fleetd's computers on ${whose} plan and credits` : !w.solo && own.length === 0 && machines.length === 0 ? ", so the workspace pays for it" : "";
  return { text: `Your work runs on ${on}${pays}.`, waits: false };
}

/** Removing the workspace's key for `company`: what each person's work on it runs on after. */
export function keyRemoved(company: Paid, at: { readonly noMachine: boolean; readonly solo: boolean }): string {
  const { row, signIn, machine } = NAMES[company];
  const machines = machine && !at.noMachine;
  const gone = at.noMachine ? "" : "Every machine deletes it. ";
  if (at.solo) return `${gone}Your work on ${row} then runs on your own ${signIn} sign-in${machines ? ", or each machine's own" : ", and waits until you have one"}.`;
  return `${gone}Each person's work on ${row} then runs on their own ${signIn} sign-in, and waits until they have one. Work nobody asked for runs on the owner's${machines ? ", or each machine's own" : ""}.`;
}

/** Who pays for the work of someone invited as `role`. `key`: a key or an endpoint of the workspace's is there to run it. */
export function invitePays(role: HubRole, at: { readonly key: boolean; readonly endpoint: boolean; readonly membersMay: boolean; readonly cloud: boolean }): string {
  if (at.endpoint || (at.key && (role !== "member" || at.membersMay))) return "This workspace pays for their work, unless they sign in with their own plan.";
  return at.cloud ? "This workspace pays for fleetd's computers; they sign in to a model with their own plan." : "They sign in to a model with their own plan.";
}

/** "Everyone in Lantern Workshop", for a workspace of more than one person. */
export const everyoneIn = (label: string, people: number | undefined): string | undefined =>
  people === undefined || people < 2 ? undefined : `Everyone in ${inviteWorkspace(label) ?? "this workspace"}`;
