// Get started (#/start): a workspace's first run, on fleetd cloud and on a self-hosted workspace alike, from sign-in to
// the first time its lead says something useful about the person's own code. Three steps, each asked only when it is
// needed, in the order a person thinks of them:
//
//   1. Repo: what fleetd should work on. On the cloud one trip to GitHub (fleetd's App, its repositories chosen there),
//      then a pick; "Start without a repo" is the quiet way past it.
//   2. Model: what the agents think with, Claude, Antigravity (Google) or OpenAI, side by side as equals, the one
//      already connected picked. Claude is a subscription (its token, or on the cloud once paid its own sign-in) or an
//      API key; Antigravity is a Google sign-in on the computer agents run on, or a Gemini API key; OpenAI is the
//      person's own ChatGPT sign-in or the workspace's OpenAI key. Each is tested before the step ticks, and ticks by
//      itself where the machine's own CLI is already logged in. No trip to Settings. Claude runs only inside Claude
//      Code, Antigravity only in its own CLI, OpenAI only in fx.sh; the bot's lead and agents run on the picked one's
//      profile (Settings › Providers).
//   3. Start: what happens next, in one line (the lead reads the repo and replies with what it would do first), who
//      merges its PRs (You, and how to switch), and where it runs. On the cloud that is fleetd's computers on a plan,
//      bought here with Stripe's checkout coming back to this page, which then starts the bot by itself; a computer of
//      the person's own, free, is the quiet other way. Self-hosted, the workspace's own machine.
//
// Everything else waits until it is needed, where it is needed: the workspace's name, invites, the Vault, Tailscale,
// more machines, connections, profiles, who merges (in the bot's settings). Nothing here is stored but the repo picked
// and a Skip for now (kept.ts): GitHub, Claude, billing and the bots are the workspace's own state (state.ts).
//
// The real dependencies (fleetd-cloud: accounts, github, billing, machines):
//   - a workspace: made at the first sign-in, named from the person; a teammate joins one by its invite;
//   - a repo: the person's own GitHub connection through fleetd's App and the App on the repos (D517);
//   - a model: Claude (the workspace's API key, a person's subscription, or a computer's login), Antigravity (a
//     computer's Google sign-in, or the workspace's Gemini key) or OpenAI (the workspace's key, or the owner's ChatGPT
//     sign-in, which leads run on when there is no key);
//   - where agents run (D558): fleetd's computers on a plan or credits (no trial, no grant), or a computer of their own.
// Pure, so every state is unit-tested.
import type { Profile } from "../../../shared/contracts";
import { profileNameFor, providerOf } from "../../../shared/agentProviders";

/** A repository GitHub lets fleetd's App reach, newest push first. */
export interface StartRepo {
  readonly owner: string;
  readonly name: string;
  /** When it was last pushed to, in words ("Today", "Nov 9"). */
  readonly pushed: string;
}

/** A bot of the team, for a teammate to open. */
export interface TeamProject {
  /** Its key (`machineId/projectId`), which opens its chat. */
  readonly key: string;
  readonly name: string;
  /** Its state in a few quiet words ("3 agents at work", "Quiet since Nov 9"). */
  readonly line: string;
  readonly busy: boolean;
}

/**
 * In the desktop app, the computer it runs on joins with one press (a terminal opens, installs fleetd and joins), the
 * line then for another one: not pressed yet (`error`: why no terminal opened), a terminal opening, or one at work.
 */
export interface HereChoice {
  readonly at: "todo" | "opening" | "opened";
  /** What this computer is called: "this Mac" on macOS. */
  readonly name: string;
  readonly error?: string;
}

/** A computer of the person's own: its join line, or one joined. The Start step's other way on the cloud. */
export type ComputerStep =
  /** Nothing joined yet: the join line to paste (renewed when its code runs out; null while it is made). */
  | { readonly at: "line"; readonly line: string | null; readonly error?: string; readonly here?: HereChoice }
  /** Joined before, and offline now: agents run there once it is back. */
  | { readonly at: "offline"; readonly machine: string }
  /** Joined, and agents can't run there for another reason (claude not installed, say): the hub's words, its fix in them. */
  | { readonly at: "unusable"; readonly machine: string; readonly reason: string }
  /** Joined: agents run there. */
  | { readonly at: "ready"; readonly machine: string }
  /** A hosted provider connected, its sandboxes not ready yet (the hub's runner coming up). */
  | { readonly at: "hosted_wait"; readonly provider: string }
  /** Not ready past the bounded wait (setup/hostedWait.ts): why in the hub's words, its fix, and Try again. */
  | { readonly at: "hosted_failed"; readonly provider: string; readonly reason: string; readonly fix: string; readonly trying?: boolean }
  /** Agents run in the provider's sandboxes once Claude reaches them; on a cloud team, fleetd's computers. */
  | { readonly at: "hosted"; readonly provider: string };

/** A secret being saved from the Claude step: busy, being tested, or why it wasn't, or why Claude refused it. */
export interface KeyState {
  readonly busy?: boolean;
  /** Saved, and its Test running: the step ticks only once one worked. */
  readonly testing?: true;
  readonly error?: string;
}

/** A provider's own sign-in on a computer (its CLI's login): Sign in, its page, then the code the page shows. */
export interface SignIn {
  /** The computer it signs in on, by name ("devbox", "fleetd's computers"). */
  readonly machine: string;
  /** A computer starts for each sign-in there (fleetd's computers), which takes a moment. */
  readonly computer?: boolean;
  /** The link comes from the cloud's own server (OpenAI on a cloud workspace): no computer starts, it takes a second. */
  readonly server?: boolean;
  readonly login: "start" | "starting" | "code" | "checking";
  readonly url?: string;
  /** False when the browser kept the sign-in page from opening (a pop-up blocker): the page says to open it. */
  readonly opened?: boolean;
  readonly error?: string;
}

export type ClaudeStep =
  /** Nothing to reach yet (self-hosted: the workspace's machine not up): the step waits. */
  | { readonly at: "wait" }
  /** A computer whose claude isn't logged in: Log in, then the code from the sign-in page; or the API key. */
  | ({ readonly at: "login"; readonly key?: KeyState } & SignIn)
  /**
   * fleetd's computers (or hosted sandboxes) with no Claude reaching them: the person's subscription token (`token`,
   * its save) or the workspace's API key (`key`), pasted here. `signIn`: Claude's own sign-in on fleetd's computers,
   * once they are bought, instead of the token. `laterOk`: not bought yet, so that sign-in can come after Start's checkout.
   */
  | {
      readonly at: "account";
      readonly provider: string;
      readonly key?: KeyState;
      readonly token?: KeyState;
      readonly signIn?: SignIn;
      readonly laterOk?: true;
    }
  /** A computer logged in to Claude, and the hub's API key, which reaches it first, being tested or refused. */
  | { readonly at: "key"; readonly machine: string; readonly key: KeyState }
  /** Claude reaches the agents: what on, in a word or two. */
  | { readonly at: "done"; readonly what: string };

/** Antigravity (Google): a computer's Google sign-in, or the workspace's Gemini API key. */
export type GoogleStep =
  /** Not read yet (the workspace's computers asked where Google is signed in). */
  | { readonly at: "wait" }
  /** `signIn`: a computer to sign in on (none on the cloud before fleetd's computers are bought: `laterOk` then). */
  | { readonly at: "open"; readonly signIn?: SignIn; readonly key?: KeyState; readonly laterOk?: true }
  /** Google reaches the agents: what on, in a few words. */
  | { readonly at: "done"; readonly what: string };

/** OpenAI, through fx.sh: the person's own ChatGPT sign-in (on a computer agents run on), or the workspace's OpenAI key.
 * The same shape as Google's. */
export type OpenaiStep = GoogleStep;

export type ModelProvider = "claude" | "google" | "openai";

/** What each provider is called on Get started. */
export const PROVIDER_NAMES: Record<ModelProvider, string> = { claude: "Claude", google: "Antigravity", openai: "OpenAI" };

/** Step 2: the model the agents think with, Claude, Antigravity or OpenAI, each with its own way in. */
export interface ModelStep {
  /** The provider on show and used: picked by the person, else the one already connected, else Claude. */
  readonly picked: ModelProvider;
  readonly claude: ClaudeStep;
  readonly google: GoogleStep;
  readonly openai: OpenaiStep;
  /** Opened again with Change after it ticked: it ticks again once a provider is used. */
  readonly open?: true;
  /** On the cloud before paying: the sign-in comes after Start's checkout, and Start is open meanwhile. */
  readonly later?: true;
}

/** The picked provider's own step. */
export const pickedStep = (m: ModelStep): ClaudeStep | GoogleStep => m[m.picked];

/** Whether the step ticked: the picked provider reaches the agents (and the step wasn't opened again). */
export const modelDone = (m: ModelStep): boolean => m.open !== true && pickedStep(m).at === "done";

/** What the step ended on: "Claude · Logged in on devbox", "Antigravity · Gemini API key". */
export const modelWhat = (m: ModelStep): string => {
  const step = pickedStep(m);
  return step.at === "done" ? `${PROVIDER_NAMES[m.picked]} · ${step.what}` : PROVIDER_NAMES[m.picked];
};

/**
 * The provider shown first: the one connected when only one is, else the one the workspace's default profile runs on,
 * so Start changes nothing a person set; Claude only while the profiles aren't in yet.
 */
export const defaultProvider = (done: Readonly<Record<ModelProvider, boolean>>, runsOn: ModelProvider | undefined): ModelProvider => {
  const connected = (Object.keys(done) as ModelProvider[]).filter((p) => done[p]);
  return connected.length === 1 && connected[0] !== undefined ? connected[0] : (runsOn ?? "claude");
};

/** The provider a model runs on: Antigravity for Google's, OpenAI for OpenAI's, Claude for the rest. */
export const providerOfModel = (model: string): ModelProvider => {
  const id = providerOf(model).id;
  return id === "google" ? "google" : id === "openai" ? "openai" : "claude";
};

/** The workspace's default profile's provider; undefined while there is none. */
export const runsOnOf = (profiles: readonly Profile[] | undefined): ModelProvider | undefined => {
  const first = profiles?.find((p) => p.default);
  return first === undefined ? undefined : providerOfModel(first.model);
};

/** The note of the default a workspace starts with (the workspace's migration and the cloud's seed). */
export const STARTING_NOTE = "The default: design, architecture and anything subtle. When in doubt, this one.";

/**
 * Whether the default is still the one the workspace started with, which no person set: `high`, with its own note,
 * set within a second of `medium` (both made together, and only people edit profiles), and no lead profile marked.
 * Anything else, a person set: Start then changes only its own bot.
 */
export const startingDefault = (profiles: readonly Profile[]): boolean => {
  const first = profiles.find((p) => p.default);
  const medium = profiles.find((p) => p.name === "medium");
  if (first === undefined || medium === undefined) return false;
  if (first.name !== "high" || first.note !== STARTING_NOTE || profiles.some((p) => p.lead === true)) return false;
  const apart = Math.abs(Date.parse(first.updatedAt) - Date.parse(medium.updatedAt));
  return Number.isFinite(apart) && apart < 1000;
};

/**
 * What Start does with the workspace's profiles so the new bot runs on `provider`:
 * - `none`: its lead already starts on it (the default runs on it, and no lead profile says otherwise);
 * - the default is the one the workspace started with: a profile on it becomes the default and the lead's (`use`,
 *   made first when none runs on it: `make`), so the bot's lead, its agents and reviews run on what was connected;
 * - a person set the default: nothing of the workspace's changes; the bot's own lead runs on a profile on it
 *   (`bot`, `make` first when none runs on it), which its agents may pick too.
 */
export type ProfilePlan =
  | { readonly kind: "none" }
  | { readonly kind: "use"; readonly id: number }
  | { readonly kind: "make"; readonly name: string; readonly model: string; readonly forBot: boolean }
  | { readonly kind: "bot"; readonly name: string };

export const profilePlan = (profiles: readonly Profile[], models: readonly { readonly id: string }[], provider: ModelProvider): ProfilePlan | null => {
  const on = (p: Profile) => providerOfModel(p.model) === provider;
  const first = profiles.find((p) => p.default);
  const marked = profiles.find((p) => p.lead === true);
  if (first !== undefined && on(first) && (marked === undefined || on(marked))) return { kind: "none" };
  const workspace = startingDefault(profiles);
  // On the bot's own lead: the lead profile when it runs on it, else the first that does.
  const have = marked !== undefined && on(marked) ? marked : profiles.find(on);
  if (have !== undefined) return workspace ? { kind: "use", id: have.id } : { kind: "bot", name: have.name };
  const offered = models.find((m) => providerOfModel(m.id) === provider);
  if (offered === undefined) return null;
  return { kind: "make", name: profileNameFor(provider === "google" ? "antigravity" : provider, profiles), model: offered.id, forBot: !workspace };
};

/** The facts of Google's step (state.ts reads them from antigravity_status and the page's own calls). */
export interface GoogleFacts {
  /** antigravity_status answered (or failed: then only the key is offered). */
  readonly known: boolean;
  /** A computer agents run on that is signed in to Google: its name. */
  readonly signedIn: string | null;
  /** The workspace's Gemini key: none; its last Test worked; its Test not in yet; refused, in Google's words. */
  readonly teamKey: false | "works" | "testing" | { readonly failed: string };
  /** The computer a sign-in goes to, as its steps stand; null: none can take one now. */
  readonly signIn: SignIn | null;
  readonly key?: KeyState;
  /** The cloud before paying: a sign-in comes after Start's checkout. */
  readonly laterOk?: boolean;
}

/** Google's step, done only once Google really reaches the agents: a computer's sign-in, or a key Google took. */
export const googleStepOf = (f: GoogleFacts): GoogleStep => {
  if (f.teamKey === "works") return { at: "done", what: "Gemini API key" };
  if (f.signedIn !== null) return { at: "done", what: `Signed in on ${f.signedIn}` };
  if (!f.known) return { at: "wait" };
  const key: KeyState | undefined =
    f.key?.busy === true
      ? f.key
      : f.teamKey === "testing"
        ? { busy: true, testing: true }
        : typeof f.teamKey === "object"
          ? { error: f.key?.error ?? f.teamKey.failed }
          : f.key;
  return { at: "open", ...(f.signIn === null ? {} : { signIn: f.signIn }), ...(key === undefined ? {} : { key }), ...(f.laterOk === true ? { laterOk: true as const } : {}) };
};

export type GithubStep =
  | { readonly at: "todo"; readonly error?: string }
  /** On the way to GitHub: this tab leaves for its page. */
  | { readonly at: "waiting" }
  /** A member of an organization asked one of its owners on GitHub to install the App. */
  | { readonly at: "requested" }
  /** Kept for a teammate's row: they went on without connecting. */
  | { readonly at: "skipped" }
  | { readonly at: "done"; readonly login: string };

/** Step 1: what fleetd works on. */
export type RepoStep =
  /** GitHub isn't connected yet (or the App is on no account of the workspace): one trip there. */
  | { readonly at: "github"; readonly github: GithubStep }
  | {
      readonly at: "pick";
      readonly repos: readonly StartRepo[];
      readonly query: string;
      /** The list is being read. */
      readonly loading?: boolean;
      /** Why the list couldn't be read. */
      readonly problem?: string;
      /** The App reaches no repository of the team's yet: Choose repositories goes back to GitHub's install page. */
      readonly none?: true;
      /** The cloud listed only the newest of them: Find searches those alone. */
      readonly truncated?: true;
      /** Self-hosted: the machine's checkouts and gh's list, nothing of fleetd's App to choose more on. */
      readonly local?: true;
      /** Self-hosted with gh logged in nowhere: only the machines' checkouts are listed. */
      readonly noGithub?: true;
    }
  /** Picked: `owner/name`, or null to start without one (a folder of its own). */
  | { readonly at: "picked"; readonly repo: string | null };

/** One of the plans fleetd's computers are sold on, as the cloud answers it (GET /billing/v1). */
export interface PlanChoice {
  readonly key: string;
  readonly name: string;
  readonly priceCents: number;
  /** The computer time it includes each month, in dollars' cents. */
  readonly creditsCents: number;
  readonly agentsAtOnce?: number;
}

/** Where the bot will run, said in the Start step. */
export type RunStep =
  /** fleetd's computers, paid for: a plan or credits. `what`: the plan's name, or the credits left in words. */
  | { readonly at: "fleetd"; readonly what: string }
  /**
   * fleetd's computers, not bought yet: its plans (one picked, the first by default). `canBuy`: an owner or admin.
   * `message`: why they stopped, on a workspace that had a plan or credits before. `back`: what Stripe's checkout
   * came back with: `paid` while Stripe's word reaches the workspace, `cancelled` when nothing was charged.
   */
  | {
      readonly at: "buy";
      readonly plans: readonly PlanChoice[];
      readonly picked: string;
      readonly canBuy: boolean;
      readonly message?: string;
      readonly back?: "paid" | "cancelled";
      /** Bought for a business: Stripe asks its VAT number, name and address. Else a person's: country and postcode. */
      readonly business?: true;
    }
  /** A computer of the person's own, asked for instead (`computer`: its line or the one joined). */
  | { readonly at: "own"; readonly computer: ComputerStep; readonly fleetd: boolean }
  /** Self-hosted: the workspace's own machine. */
  | { readonly at: "machine"; readonly machine: string };

/** Step 3's button: ready, the bot being made, Stripe's page opening, or why it didn't go. */
export type StartStep =
  | { readonly at: "todo"; readonly error?: string }
  | { readonly at: "checkout" }
  | { readonly at: "adding"; readonly what: string }
  /** The workspace has its bot: nothing is left here. */
  | { readonly at: "made"; readonly name: string };

export type StartPath = "cloud" | "self";

export type StartView =
  | {
      readonly who: "owner";
      readonly path: StartPath;
      readonly team: string;
      readonly repo: RepoStep;
      readonly model: ModelStep;
      readonly run: RunStep;
      readonly start: StartStep;
      /** Who merges the new bot's PRs: the person (the default), or fleetd. */
      readonly merges: "people" | "fleetd";
    }
  | {
      readonly who: "teammate";
      readonly team: string;
      readonly github: GithubStep;
      readonly projects: readonly TeamProject[];
    };

export type StepId = "repo" | "model" | "start" | "github" | "project";

/** The Claude step's facts (state.ts reads them from the hub): what reaches the agents, and the steps before it. */
export interface ClaudeFacts {
  /**
   * The hub's API key: none; saved, and its last Test worked; saved, its Test not in yet; or refused, in the Test's
   * words. A key is ticked only once a Test worked: one Claude refuses is saved all the same, and the first message
   * met it (S1).
   */
  readonly hubKey: false | "works" | "testing" | { readonly failed: string };
  /** What the team's leads run on (claude_accounts_get `leadsRunOn`); undefined until it is read. */
  readonly leadsRunOn: "account" | "machine_login" | "refused" | undefined;
  /** A computer of the team's own, online with its claude logged in: its name. */
  readonly ready: string | null;
  /**
   * Agents will run on fleetd's computers (or hosted sandboxes): bought or not yet, Claude is asked for now, so the
   * person isn't sent back to it after paying. False on a computer of the team's own, or self-hosted.
   */
  readonly hosted: boolean;
  /** A computer of the team's own has joined (its claude logged in or not). */
  readonly joined: boolean;
  /** Where hosted agents run, in words (fleetd's computers on a cloud team). */
  readonly provider: string;
  /** A joined computer whose claude is logged out: its Log in step. */
  readonly login: Extract<ClaudeStep, { at: "login" }> | null;
  readonly key?: KeyState;
  /** The person's subscription token being saved or tested. */
  readonly token?: KeyState;
  /** Claude's own sign-in on fleetd's computers, once they are bought. */
  readonly signIn?: SignIn;
  /** Not bought yet: that sign-in can come after Start's checkout. */
  readonly laterOk?: boolean;
}

/**
 * The Claude step, done only when Claude really reaches the agents: the hub's API key; a computer's own login; or, in
 * hosted sandboxes (fleetd's computers), an account the leads run on, since a box has no login of its own. A runner
 * that is up is no Claude: a new cloud team's was, and its first bot was refused for its sign-in (G1).
 */
export const claudeStepOf = (f: ClaudeFacts): ClaudeStep => {
  if (f.hubKey === "works") return { at: "done", what: "API key" };
  if (f.hubKey === false) return claudeWithoutKey(f);
  // Saved and not working yet: the step stays open on the key, its Test running or what Claude said of it.
  const key: KeyState =
    f.key?.busy === true ? f.key : f.hubKey === "testing" ? { busy: true, testing: true } : { error: f.key?.error ?? f.hubKey.failed };
  const open = claudeWithoutKey({ ...f, key, login: f.login === null ? null : { ...f.login, key } });
  if (open.at !== "done") return open;
  return f.ready !== null ? { at: "key", machine: f.ready, key } : { at: "account", provider: f.provider, key, ...accountWays(f) };
};

/** The account step's ways in besides the key: the token being saved, and the sign-in now or after paying. */
const accountWays = (f: ClaudeFacts) => ({
  ...(f.token === undefined ? {} : { token: f.token }),
  ...(f.signIn === undefined ? {} : { signIn: f.signIn }),
  ...(f.laterOk === true ? { laterOk: true as const } : {}),
});

/** The step as it is with no key of the hub's: each place's own way in. */
const claudeWithoutKey = (f: ClaudeFacts): ClaudeStep =>
  f.ready !== null
    ? { at: "done", what: `Logged in on ${f.ready}` }
    : f.hosted && f.leadsRunOn === "account"
      ? { at: "done", what: "Subscription" }
      : f.login !== null && f.joined
        ? f.login
        : f.hosted
          ? { at: "account", provider: f.provider, ...(f.key === undefined ? {} : { key: f.key }), ...accountWays(f) }
          : { at: "wait" };

/** The workspace's computers, paid for or chosen: Start can make the bot. */
export const runReady = (run: RunStep): boolean =>
  run.at === "fleetd" || run.at === "machine" || (run.at === "own" && (run.computer.at === "ready" || run.computer.at === "hosted"));

/** Whether a step needs nothing more. */
export const stepDone = (view: StartView, step: StepId): boolean => {
  if (view.who === "teammate") return step === "github" ? view.github.at === "done" || view.github.at === "requested" : false;
  if (step === "repo") return view.repo.at === "picked";
  if (step === "model") return modelDone(view.model);
  return view.start.at === "made";
};

/** Whether the page goes past a step: done, or the model's sign-in left until after Start's checkout. */
const stepPassed = (view: StartView, step: StepId): boolean => stepDone(view, step) || (view.who === "owner" && step === "model" && view.model.later === true);

/**
 * The steps the page shows, in order: the same three on both paths. A teammate's workspace has its bots already:
 * theirs open first, and their own GitHub is one row under them.
 */
export const stepsOf = (view: StartView): readonly StepId[] => (view.who === "owner" ? ["repo", "model", "start"] : ["project", "github"]);

/** The one step open now: the first not done; for a teammate, always the workspace's bots. */
export const currentStep = (view: StartView): StepId => (view.who === "teammate" ? "project" : (stepsOf(view).find((s) => !stepPassed(view, s)) ?? "start"));

/** How many steps are left, for the quiet Finish setting up row once the person has gone on to the app. */
export const stepsLeft = (view: StartView): number => {
  if (view.who === "teammate") return view.github.at === "done" || view.github.at === "requested" ? 0 : 1;
  return stepsOf(view).filter((s) => !stepDone(view, s)).length;
};

/**
 * Whether Get started goes home: an owner's, once nothing is left (their first bot's chat is home), unless it was
 * opened `again` from Settings' Setup guide, which shows it done.
 */
export const goesHome = (view: StartView | null, again: boolean): boolean => !again && view !== null && view.who === "owner" && stepsLeft(view) === 0;

/** Whether a secret is being saved or a sign-in checked in the model step. */
const modelBusy = (m: ModelStep): boolean => {
  const c = m.claude;
  const signing = (s: SignIn | undefined) => s?.login === "checking" || s?.login === "starting";
  if (m.picked !== "claude") {
    const g = m[m.picked];
    return g.at === "open" && (g.key?.busy === true || signing(g.signIn));
  }
  if (c.at === "login") return c.login === "checking" || c.key?.busy === true;
  return (c.at === "account" || c.at === "key") && (c.key?.busy === true || (c.at === "account" && (c.token?.busy === true || signing(c.signIn))));
};

/** The bot over the page: waiting with you, thinking while something is checked, at work while the bot is made. */
export const botOf = (view: StartView): "idle" | "thinking" | "working" | "done" => {
  if (view.who === "owner") {
    if (view.start.at === "adding") return "working";
    if (view.start.at === "checkout" || (view.run.at === "buy" && view.run.back === "paid")) return "thinking";
    if (modelBusy(view.model)) return "thinking";
    if (view.repo.at === "github" && view.repo.github.at === "waiting") return "thinking";
    if (view.repo.at === "picked" && modelDone(view.model)) return "done";
    return "idle";
  }
  return view.github.at === "waiting" ? "thinking" : "idle";
};

/** A plan's price and what it includes, in a few words: "$20 a month · $30 of computer time". */
export const planLine = (p: PlanChoice): string => `${dollars(p.priceCents)} a month · ${dollars(p.creditsCents)} of computer time`;

/** Cents as whole dollars where they are whole: "$20", "$12.50". */
export const dollars = (cents: number): string => `$${cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2)}`;

/** The repo's name for the Start step's line, or the bot's own folder. */
export const repoWords = (repo: string | null): string => repo ?? "a folder of its own";

/** Repos the field's words match, by name or owner. */
export const matching = (repos: readonly StartRepo[], query: string): readonly StartRepo[] => {
  const q = query.trim().toLowerCase();
  return q === "" ? repos : repos.filter((r) => `${r.owner}/${r.name}`.toLowerCase().includes(q));
};

const DAY_MS = 86_400_000;

/** A last push in words, against `now`: Today, Yesterday, a weekday this week, "Nov 9" this year, else "Dec 2025". */
export const pushedWords = (iso: string, now: number, timeZone?: string): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const zone = timeZone === undefined ? {} : { timeZone };
  const day = (ms: number) => new Date(ms).toLocaleDateString("en-CA", zone);
  if (day(at) === day(now)) return "Today";
  if (day(at) === day(now - DAY_MS)) return "Yesterday";
  if (now - at < 6 * DAY_MS && at <= now) return new Date(at).toLocaleDateString("en", { weekday: "long", ...zone });
  const year = (ms: number) => new Date(ms).toLocaleDateString("en", { year: "numeric", ...zone });
  if (year(at) === year(now))
    return new Date(at).toLocaleDateString("en", {
      month: "short",
      day: "numeric",
      ...zone,
    });
  return new Date(at).toLocaleDateString("en", {
    month: "short",
    year: "numeric",
    ...zone,
  });
};

/** What GitHub's trip ended on, from the `?github=` it came back with; null when this page wasn't its end. */
export type GithubReturn = { readonly at: "connected" | "installed" | "requested" } | { readonly at: "failed"; readonly why: string };

export const githubReturnOf = (search: string): GithubReturn | null => {
  const query = new URLSearchParams(search);
  const said = query.get("github");
  if (said === "connected" || said === "installed" || said === "requested") return { at: said };
  if (said === "failed")
    return {
      at: "failed",
      // Words only: an address in them (GitHub's own, say) is never shown raw.
      why:
        (query.get("why") ?? "")
          .replace(/\s*\((?:https?:\/\/|www\.)[^)]*\)/giu, "")
          .replace(/\b(?:https?:\/\/|www\.)\S*?(?=[.,;:!?)]?(?:\s|$))/giu, "")
          .replace(/\s+([.,:;])/gu, "$1")
          .replace(/\s+/gu, " ")
          .trim()
          .slice(0, 300) || "GitHub didn't finish connecting.",
    };
  return null;
};

/** The same address without GitHub's words, for history.replaceState once they are read. */
export const withoutGithubReturn = (search: string): string => {
  const query = new URLSearchParams(search);
  query.delete("github");
  query.delete("why");
  const left = query.toString();
  return left === "" ? "" : `?${left}`;
};

/**
 * The join line with the person's commit identity on it (`--git-identity`), once their GitHub is connected: their name
 * and GitHub's noreply address, so their agents' commits are theirs. Without one the machine's own git user, else the
 * workspace's name, is used (cli/setup/wizard.ts joinIdentity), never an agent's id (S3). A line that has one keeps it.
 */
export const lineWithIdentity = (line: string, github: { readonly login: string; readonly userId: number } | undefined, name: string | undefined): string => {
  if (github === undefined || line.includes("--git-identity")) return line;
  const who = (name ?? "").replace(/[<>'"\\$`]/gu, "").trim() || github.login;
  return `${line} --git-identity '${who} <${String(github.userId)}+${github.login}@users.noreply.github.com>'`;
};

/** The hub's words for a machine whose claude isn't logged in (the node's runner_info problem, kept as degradedReason). */
export const claudeLoggedOut = (machine: { readonly status: string; readonly degradedReason?: string | undefined }): boolean =>
  machine.status === "degraded" && /not logged in/iu.test(machine.degradedReason ?? "");

/** A teammate's row of a bot: its agents at work, else when it was last busy. */
export const projectLine = (running: number, working: boolean, lastActivityAt: string, now: number, timeZone?: string): string => {
  if (running > 0) return `${String(running)} ${running === 1 ? "agent" : "agents"} at work`;
  if (working) return "At work";
  const when = pushedWords(lastActivityAt, now, timeZone);
  return when === "" ? "Quiet" : when === "Today" ? "Quiet today" : `Quiet since ${when}`;
};
