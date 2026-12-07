// What a launch's Claude account is decided from (index.ts reads it from the database): the hub's setup at one
// moment, whose work a launch is, and what it runs on or why it can't run.
import type {
  ClaudeAccount,
  ClaudeChoice,
  ClaudeHubApi,
  ClaudeRunsOn,
  ClaudeSeal,
  ClaudeSettings,
  ClaudeSubscription,
  HubRole,
  Person,
  PersonClaude,
} from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { isSealedSecret } from "../approvals/sink.ts";
import { administers, refOf } from "../people/roles.ts";

export const CONNECT_REFUSAL = "Connect your Claude to start this order.";

/** Whose work a launch is: the hub's (a lead, or work nobody started), or a person's (their order, their project). */
export type Whose = { hub: true } | { person: string };

/** `hub`, or the person's id: how the hub and the node key an account's records and usage. */
export const accountKey = (a: ClaudeAccount) => (a.kind === "hub" ? "hub" : a.personId);
export function accountFromKey(key: string): ClaudeAccount | undefined {
  if (key === "hub") return { kind: "hub" };
  return /^p_[a-z2-7]{8}$/.test(key) ? { kind: "person", personId: key } : undefined;
}

/** One way some work could run, and whether it is there. */
type Way = { account: ClaudeAccount; held?: string[]; barred?: string };

/** What a provider's refusals say: Claude's, Google's (model_accounts). The rules are the same for every provider. */
export type SetupWords = {
  /** The account some work needs: "The workspace's API key". */
  account: (a: ClaudeAccount) => string;
  /** How it is set up: "Connect the subscription in Settings › Accounts › Claude". */
  connect: (a: ClaudeAccount) => string;
  /** A person's order with no way to run. */
  refusal: string;
  /** How a person connects their own, mid-sentence. */
  subscribe: string;
  /** Where they do it: "Settings › Accounts › Claude". */
  place: string;
  /** How a person's own sign-in gets onto one machine, for a provider whose sign-ins are made on each machine for
   * itself rather than spread (OpenAI's). */
  signInOn?: (machine: string) => string;
  /** For the same provider: a sign-in of that machine's refused, how the person makes it again there. */
  signInAgainOn?: (machine: string) => string;
};

export const CLAUDE_WORDS: SetupWords = {
  account: (a) => (a.kind === "hub" ? "The workspace's API key" : "The Claude subscription this runs on"),
  connect: (a) =>
    a.kind === "hub" ? "Save the workspace's API key on the Workspace pages of the app's Settings" : "Connect the subscription in Settings › Accounts › Claude",
  refusal: CONNECT_REFUSAL,
  subscribe: "connect your subscription in Settings › Accounts › Claude (paste the token `claude setup-token` prints)",
  place: "Settings › Accounts › Claude",
};

export const GOOGLE_WORDS: SetupWords = {
  account: (a) => (a.kind === "hub" ? "The workspace's Gemini key" : "The Google sign-in this runs on"),
  connect: (a) =>
    a.kind === "hub"
      ? "Save the workspace's Gemini key on the Workspace pages of the app's Settings"
      : "Sign in with Google in Settings › Accounts › Google Antigravity",
  refusal: "Connect your Google Antigravity to start this order.",
  subscribe: "sign in with Google in Settings › Accounts › Google Antigravity",
  place: "Settings › Accounts › Google Antigravity",
};

export const OPENAI_WORDS: SetupWords = {
  account: (a) => (a.kind === "hub" ? "The workspace's OpenAI key" : "The ChatGPT sign-in this runs on"),
  connect: (a) =>
    a.kind === "hub" ? "Save the workspace's OpenAI key on the Workspace pages of the app's Settings" : "Sign in with ChatGPT in Settings › Accounts › OpenAI",
  refusal: "Connect your OpenAI to start this order.",
  subscribe: "sign in with ChatGPT in Settings › Accounts › OpenAI",
  place: "Settings › Accounts › OpenAI",
  signInOn: (machine) => `Sign in with ChatGPT on ${machine} too: in Settings › Accounts › OpenAI, pick Sign in on ${machine}, while ${machine} is online.`,
  signInAgainOn: (machine) => `This ran on ${machine}, so pick Sign in on ${machine} there.`,
};

/** A thread's account as thread_accounts and usage key it: Claude's `hub` or person id as they were, another
 * provider's under its name (`google:hub`, `google:p_abcdefgh`), so a limit on one pauses only that account. */
export const modelAccountKey = (provider: string, a: ClaudeAccount) => (provider === "claude" ? accountKey(a) : `${provider}:${accountKey(a)}`);

/** The hub's Claude setup at one moment: what a launch's account is decided from. */
export class Setup {
  constructor(
    readonly hubApi: ClaudeHubApi | undefined,
    readonly settings: ClaudeSettings,
    readonly subscriptions: Map<string, ClaudeSubscription>,
    readonly choices: Map<string, ClaudeChoice>,
    /** The first owner still on the hub. */
    readonly owner: string | undefined,
    readonly roles: Map<string, HubRole>,
    readonly words: SetupWords = CLAUDE_WORDS,
  ) {}

  /** Anything at all is set up: else every machine runs on its own `claude login`. */
  configured(): boolean {
    return this.hubApi !== undefined || this.subscriptions.size > 0;
  }

  private hubHeld = () => this.hubApi?.sealedOn.map((s) => s.machineId);
  private subscriptionHeld = (person: string) => this.subscriptions.get(person)?.sealedOn.map((s) => s.machineId);

  /** The hub's API is the person's to use: it is set up, and they administer the hub or members may use it. */
  mayUseHubApi(person: string): boolean {
    const role = this.roles.get(person);
    return this.hubApi !== undefined && (this.settings.membersUseHubApi || (role !== undefined && administers(role)));
  }

  /**
   * What `whose` work runs on, on `machine` (undefined: on any machine holding it): the first of its ways that is set
   * up, theirs to use and held on the machine. One set up but on no such machine refuses the work there rather than
   * run it on the machine's own login.
   */
  runsOn(whose: Whose, machine?: string): ClaudeRunsOn {
    if (!this.configured()) return { kind: "machine_login" };
    const hub: Way = { account: { kind: "hub" }, held: this.hubHeld() };
    let ways: Way[];
    if ("hub" in whose) {
      ways = [hub];
      if (this.owner !== undefined) {
        ways.push({ account: { kind: "person", personId: this.owner }, held: this.subscriptionHeld(this.owner) });
      }
    } else {
      const person = whose.person;
      const own: Way = { account: { kind: "person", personId: person }, held: this.subscriptionHeld(person) };
      const theHub: Way = {
        ...hub,
        ...(this.hubApi !== undefined && !this.mayUseHubApi(person) ? { barred: "members may not use the workspace's API on this workspace" } : {}),
      };
      const choice = this.choices.get(person);
      ways = choice === "subscription" ? [own] : choice === "hub_api" ? [theHub] : [own, theHub];
    }
    const usable = ways.filter((w): w is Way & { held: string[] } => w.barred === undefined && w.held !== undefined);
    const onMachine = usable.find((w) => (machine === undefined ? w.held.length > 0 : w.held.includes(machine)));
    if (onMachine) return { kind: "account", account: onMachine.account };
    // Set up, but not on this machine: refused there, never run on the machine's own login instead.
    const first = usable[0];
    if (first) {
      const [place, when] =
        machine !== undefined ? [`on ${machine}`, `while ${machine} is online`] : ["on any machine", "while the machines are online"];
      const fix =
        machine !== undefined && first.account.kind === "person" && this.words.signInOn !== undefined
          ? this.words.signInOn(machine)
          : `${this.words.connect(first.account)} again ${when}.`;
      return { kind: "refused", message: `${this.words.account(first.account)} isn't ${place}.`, fix };
    }
    // Only members' subscriptions are set up: projects' leads keep the machines' own login.
    if ("hub" in whose) return { kind: "machine_login" };
    return { kind: "refused", message: this.words.refusal, fix: this.connectFix(whose.person) };
  }

  /** What someone with no way to run does, in their own settings. */
  private connectFix(person: string): string {
    const subscribe = this.words.subscribe;
    const choice = this.choices.get(person);
    if (choice === "hub_api" && this.hubApi === undefined) {
      return `The workspace has no API key yet: ${subscribe}, or ask an admin to add one on the Workspace pages of the app's Settings.`;
    }
    if (choice === "hub_api") return `Members may not use the workspace's API on this workspace: ${subscribe}, or ask an admin.`;
    if (this.hubApi !== undefined && !this.mayUseHubApi(person)) return `Members may not use the workspace's API on this workspace: ${subscribe}.`;
    return `Open ${this.words.place} and ${subscribe}.`;
  }

  /** A person's setup as the tools show it. */
  person(person: Person): PersonClaude {
    const id = person.personId;
    const choice = this.choices.get(id);
    const subscription = this.subscriptions.get(id);
    return {
      person: refOf(person),
      ...(choice !== undefined ? { choice } : {}),
      ...(subscription !== undefined ? { subscription } : {}),
      mayUseHubApi: this.mayUseHubApi(id),
      runsOn: this.runsOn({ person: id }),
    };
  }
}

/** Why a launch can't run, and what to do. */
export type Refusal = { message: string; fix: string };

/** What a machine's node said of Claude accounts in its hello. */
export type NodeAccounts = "runs" | "too_old" | "offline";

/** What `whose` work on `machine` runs on: undefined for the machine's own login; a Refusal when it can't run. */
export function launchAccount(setup: Setup, whose: Whose, machine: string, node: () => NodeAccounts): ClaudeAccount | undefined | Refusal {
  const on = setup.runsOn(whose, machine);
  if (on.kind === "machine_login") return undefined;
  if (on.kind === "refused") return { message: on.message, fix: on.fix };
  const state = node();
  if (state === "runs") return on.account;
  if (state === "too_old") {
    return { message: `${machine}'s node is too old to run work on a Claude account.`, fix: `Run fleetd update on ${machine}.` };
  }
  return {
    message: `${machine}'s node is offline, so no work starts there.`,
    fix: `It starts once ${machine}'s node links again: check that fleetd's node runs there.`,
  };
}

export const isRefusal = (v: ClaudeAccount | undefined | Refusal): v is Refusal => v !== undefined && "message" in v;

/**
 * Whether a lead on `machine` would launch now on another account than its thread did (`was`; none: the machine's own
 * login): the hub's API key or the owner's subscription saved since its bot was made without one, or removed since.
 * Its next turn then starts a fresh session on the one it runs on now (the hub's leads/index.ts, fleetd cloud's
 * leads/fresh.ts). A lead refused now keeps its thread, as its launch would be refused.
 */
export function leadAccountMoved(setup: Setup, machine: string, was: ClaudeAccount | undefined): boolean {
  const on = setup.runsOn({ hub: true }, machine);
  if (on.kind === "refused") return false;
  return (on.kind === "account" ? accountKey(on.account) : undefined) !== (was === undefined ? undefined : accountKey(was));
}

/** The node capability a machine needs to run work on a Claude account. */
export const CAP_CLAUDE_ACCOUNTS = "claude_accounts";

/** The seals of one secret: each a sealed box, no machine twice (claude_accounts.rs `seals_distinct`). */
export function checkSeals(seals: unknown): ClaudeSeal[] {
  if (!Array.isArray(seals)) throw new ToolError("invalid", "sealed is a list of { machineId, sealed }.");
  const seen = new Set<string>();
  for (const s of seals as ClaudeSeal[]) {
    if (typeof s?.machineId !== "string" || typeof s.sealed !== "string" || !isSealedSecret(s.sealed)) {
      throw new ToolError("invalid", "each seal is { machineId, sealed }, sealed a sealed box in standard base64.");
    }
    if (seen.has(s.machineId)) throw new ToolError("invalid", `${s.machineId} is sealed to twice.`);
    seen.add(s.machineId);
  }
  return seals as ClaudeSeal[];
}
