// What a launch's Claude account is decided from (index.ts reads it from the database): the hub's setup at one
// moment, whose work a launch is, and what it runs on or why it can't run.
import type {
  ClaudeAccount,
  ClaudeAccountRow,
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
import { accountFromKey, accountKey, accountOf, modelAccountKey } from "../../shared/account_key.ts";
import { isSealedSecret } from "../approvals/sink.ts";
import { administers, refOf } from "../people/roles.ts";
import { resetText } from "../usage/state.ts";

/** The one line work waits with when the person who asked for it has no Claude account to run it on. */
const waitingFor = (plans: string) => (name: string, limited = false) =>
  `Waiting for ${name}'s ${plans}: ${limited ? "all are at their usage limit" : "none is connected"}.`;
export const CONNECT_REFUSAL = waitingFor("Claude accounts");

/** The hub (including shared orders), or a personal order whose starter is present or has left. */
/** `removed`: no one's accounts run it, and it waits; `why` says what it waits for (default: an order's starter left). */
export type Whose = { hub: true } | { person: string } | { removed: true; why?: { message: string; fix: string } };

export { accountFromKey, accountKey, accountOf, modelAccountKey };
export const newAccountId = (personId: string) => `${personId}.${crypto.randomUUID().replaceAll("-", "")}`;
export type Room = { limited?: boolean; until?: string; room?: number };
export type RoomOf = (key: string, machine?: string, connectedAt?: string) => Room | undefined;
export type CurrentAccount = string | { retry: string };

/** One way some work could run, and whether it is there. */
type Way = { account: ClaudeAccount; held?: string[]; barred?: string };

/** What a provider's refusals say: Claude's, Google's (model_accounts). The rules are the same for every provider. */
export type SetupWords = {
  /** The account some work needs: "The workspace's API key". */
  account: (a: ClaudeAccount) => string;
  /** How it is set up: "Sign in with Claude in Settings › AI". */
  connect: (a: ClaudeAccount) => string;
  /** Work `name` asked for with no way to run. */
  refusal: (name: string, limited?: boolean) => string;
  /** How a person connects their own, mid-sentence. */
  subscribe: string;
  /** Where they do it: "Settings › AI". */
  place: string;
};

export const CLAUDE_WORDS: SetupWords = {
  account: (a) => (a.kind === "hub" ? "The workspace's API key" : "The Claude subscription this runs on"),
  connect: (a) =>
    a.kind === "hub" ? "Save the workspace's API key in Settings › AI" : "Sign in with Claude in Settings › AI",
  refusal: CONNECT_REFUSAL,
  subscribe: "sign in with Claude in Settings › AI (or paste a token from its menu)",
  place: "Settings › AI",
};

export const GOOGLE_WORDS: SetupWords = {
  account: (a) => (a.kind === "hub" ? "The workspace's Gemini key" : "The Google sign-in this runs on"),
  connect: (a) =>
    a.kind === "hub"
      ? "Save the workspace's Gemini key in Settings › AI"
      : "Sign in with Google in Settings › AI",
  refusal: waitingFor("Google sign-ins"),
  subscribe: "sign in with Google in Settings › AI",
  place: "Settings › AI",
};

export const XAI_WORDS: SetupWords = {
  account: (a) => a.kind === "hub" ? "The workspace's xAI key" : "The Grok subscription this runs on",
  connect: (a) => a.kind === "hub" ? "Save the workspace's xAI key in Settings › Providers › Grok Build" : "Sign in with your Grok subscription in Settings › Providers › Grok Build",
  refusal: waitingFor("Grok subscriptions"),
  subscribe: "sign in with your Grok subscription in Settings › Providers › Grok Build",
  place: "Settings › Providers › Grok Build",
};

export const OPENAI_WORDS: SetupWords = {
  account: (a) => (a.kind === "hub" ? "The workspace's OpenAI key" : "The ChatGPT sign-in this runs on"),
  connect: (a) =>
    a.kind === "hub" ? "Save the workspace's OpenAI key in Settings › AI" : "Sign in with ChatGPT in Settings › AI",
  refusal: waitingFor("ChatGPT sign-ins"),
  subscribe: "sign in with ChatGPT in Settings › AI",
  place: "Settings › AI",
};

/** The hub's Claude setup at one moment: what a launch's account is decided from. Whoever asked for some work pays for
 * it: it runs on that person's own plan when they connected one, else on the workspace's key when it is theirs to use.
 * Work no person asked for runs on the key, else the owner's plan. Nobody else's plan ever runs it. */
export class Setup {
  constructor(
    readonly hubApi: ClaudeHubApi | undefined,
    readonly settings: ClaudeSettings,
    readonly subscriptions: Map<string, ClaudeSubscription>,
    /** The first owner still on the hub. */
    readonly owner: string | undefined,
    readonly roles: Map<string, HubRole>,
    readonly words: SetupWords = CLAUDE_WORDS,
    /** People's names, for the line work waits with. */
    readonly names: Map<string, string> = new Map(),
    readonly provider = "claude",
    readonly reading?: RoomOf,
  ) {}

  /** Anything at all is set up: else every machine runs on its own `claude login`. */
  configured(): boolean {
    return this.hubApi !== undefined || this.subscriptions.size > 0;
  }

  private hubHeld = () => this.hubApi?.sealedOn.map((s) => s.machineId);
  accountsOf(person: string): ClaudeAccount[] {
    const accounts: ClaudeAccount[] = [];
    for (const key of this.subscriptions.keys()) {
      if (key === person) accounts.push({ kind: "person", personId: person });
      else if (accountOf(person, key)) accounts.push({ kind: "person", personId: person, accountId: key });
    }
    return accounts;
  }

  room(account: ClaudeAccount, machine?: string): Room | undefined {
    return this.reading?.(modelAccountKey(this.provider, account), machine, this.subscriptions.get(accountKey(account))?.connectedAt);
  }

  private plans(person: string): Way[] {
    return this.accountsOf(person).map((account) => ({ account, held: this.subscriptions.get(accountKey(account))!.sealedOn.map((seal) => seal.machineId) }));
  }

  private pick(plans: Way[], machine?: string, current?: string): Way | undefined {
    let best: Way | undefined;
    let most = -1;
    for (const plan of plans) {
      const reading = this.room(plan.account, machine);
      if (reading?.limited) continue;
      if (current === modelAccountKey(this.provider, plan.account)) return plan;
      const left = reading?.room ?? -1;
      if (!best || left > most) {
        best = plan;
        most = left;
      }
    }
    return best;
  }

  /** The hub's API is the person's to use: it is set up, and they administer the hub or members may use it. */
  mayUseHubApi(person: string): boolean {
    const role = this.roles.get(person);
    return this.hubApi !== undefined && (this.settings.membersUseHubApi || (role !== undefined && administers(role)));
  }

  /** A person's work on their own plan on `machine` may go on on the workspace's key there once the plan hits its usage
   * limit: the key is theirs to use and held on the machine. */
  keyFallback(person: string, machine: string): boolean {
    return this.mayUseHubApi(person) && (this.hubHeld()?.includes(machine) ?? false) &&
      this.plans(person).filter((plan) => plan.held?.includes(machine)).length <= 1;
  }

  /**
   * What `whose` work runs on, on `machine` (undefined: on any machine holding it): the first of its ways that is set
   * up, theirs to use and held on the machine. A person's ways are their own plan, then the workspace's key; the hub's
   * (a lead's, an automation's) are the key, then the owner's plan. One set up but on no such machine refuses the work
   * there rather than run it on the machine's own login.
   */
  runsOn(whose: Whose, machine?: string, current?: CurrentAccount, purpose: "launch" | "gate" = "launch"): ClaudeRunsOn {
    if ("removed" in whose) return { kind: "refused", ...(whose.why ?? { message: "This order's starter is no longer on this workspace.", fix: "Tell an admin the order is waiting." }) };
    // Nothing set up: the machines' own login is the owner's, so it runs only the owner's and the hub's work; a member's
    // waits for their own sign-in.
    if (this.provider === "xai" && !this.hubApi && !("hub" in whose ? this.owner && this.accountsOf(this.owner).length : this.accountsOf(whose.person).length)) {
      return { kind: "refused", message: "Grok Build isn't connected for this work.", fix: "Sign in with your Grok subscription or add an xAI key in Settings › Providers › Grok Build." };
    }
    if (!this.configured() && ("hub" in whose || whose.person === this.owner)) return { kind: "machine_login" };
    const hub: Way = { account: { kind: "hub" }, held: this.hubHeld() };
    let ways: Way[];
    if ("hub" in whose) {
      ways = [hub];
      if (this.owner !== undefined) ways.push(...this.plans(this.owner));
    } else {
      const person = whose.person;
      const theHub: Way = {
        ...hub,
        ...(this.hubApi !== undefined && !this.mayUseHubApi(person) ? { barred: "members may not use the workspace's API on this workspace" } : {}),
      };
      ways = [...this.plans(person), theHub];
    }
    const usable = ways.filter((w): w is Way & { held: string[] } => w.barred === undefined && w.held !== undefined);
    const here = usable.filter((way) => machine === undefined ? way.held.length > 0 : way.held.includes(machine));
    const key = here.find((way) => way.account.kind === "hub");
    const plans = here.filter((way) => way.account.kind === "person");
    const plan = this.pick(plans, machine, typeof current === "string" ? current : current?.retry);
    const onMachine = "hub" in whose ? key ?? plan : plan ?? key;
    if (onMachine) return { kind: "account", account: onMachine.account };
    if (plans[0]) {
      if (purpose === "gate") return { kind: "account", account: plans[0].account };
      const name = this.names.get("person" in whose ? whose.person : this.owner!) ?? "the person who asked";
      if (typeof current === "object") {
        const retry = plans.find((way) => modelAccountKey(this.provider, way.account) === current.retry);
        if (retry) return { kind: "account", account: retry.account };
      }
      const [until] = plans.flatMap(({ account }) => this.room(account, machine)?.until ?? []).sort();
      const provider = this.provider === "google" ? "Google" : this.provider === "openai" ? "ChatGPT" : this.provider === "xai" ? "Grok" : "Claude";
      const message = until
        ? `Waiting for ${name}'s ${provider} ${plans.length === 1 ? "account: at its limit" : "accounts: at their limit"} until ${resetText(until)}.`
        : this.words.refusal(name, true);
      return { kind: "refused", message, fix: "Work continues when a limit resets." };
    }
    // Set up, but not on this machine: refused there, never run on the machine's own login instead.
    const first = usable[0];
    if (first) {
      const [place, when] =
        machine !== undefined ? [`on ${machine}`, `while ${machine} is online`] : ["on any machine", "while the machines are online"];
      const fix = `${this.words.connect(first.account)} again ${when}.`;
      return { kind: "refused", message: `${this.words.account(first.account)} isn't ${place}.`, fix };
    }
    // Only members' subscriptions are set up: projects' leads keep the machines' own login.
    if ("hub" in whose) return { kind: "machine_login" };
    const name = this.names.get(whose.person) ?? "the person who asked";
    return { kind: "refused", message: this.words.refusal(name), fix: this.connectFix(whose.person) };
  }

  /** What someone with no way to run does, in their own settings. */
  private connectFix(person: string): string {
    const subscribe = this.words.subscribe;
    if (this.hubApi !== undefined && !this.mayUseHubApi(person)) return `Members may not use the workspace's API on this workspace: ${subscribe}.`;
    return `Open ${this.words.place} and ${subscribe}.`;
  }

  /** A person's setup as the tools show it. */
  person(person: Person): PersonClaude {
    const id = person.personId;
    const accounts: ClaudeAccountRow[] = this.accountsOf(id).map((account) => {
      const reading = this.room(account);
      return {
        account,
        ...this.subscriptions.get(accountKey(account))!,
        ...(reading?.room !== undefined ? { room: Math.round(reading.room) } : {}),
        ...(reading?.limited ? { limited: true } : {}),
        ...(reading?.until ? { limitedUntil: reading.until } : {}),
      };
    });
    const subscription = accounts[0] && this.subscriptions.get(accountKey(accounts[0].account));
    return {
      person: refOf(person),
      accounts,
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
export function launchAccount(setup: Setup, whose: Whose, machine: string, node: () => NodeAccounts, current?: CurrentAccount): ClaudeAccount | undefined | Refusal {
  const on = setup.runsOn(whose, machine, current);
  if (on.kind === "machine_login") return undefined;
  if (on.kind === "refused") return { message: on.message, fix: on.fix };
  const state = node();
  if (state === "runs") return on.account;
  if (state === "too_old") {
    return { message: `fleetd on ${machine} is too old to run work on a Claude account.`, fix: `Run fleetd update on ${machine}.` };
  }
  return {
    message: `${machine} is offline, so no work starts there.`,
    fix: `Work starts once ${machine} reconnects: check that fleetd runs there.`,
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
  const on = setup.runsOn({ hub: true }, machine, was && accountKey(was));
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
