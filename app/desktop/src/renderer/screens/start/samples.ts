// Get started with sample data, each step of both paths, for the QA screens (qa/registry.ts, `#/start?sample=<name>`)
// and the tests: the page itself reads the hub's own state (state.ts).
import type { StartRepo, StartView } from "./model";

// The code as the cloud mints it: one long token, which the line has to wrap.
const LINE = "curl -fsSL https://fleetd.sh | FLEETD_JOIN_CODE=fle_q7k4m2xdw9pt3vbn6hc8rj5ysa2ezu4gkf7lwo3xmd6ncp sh -s -- --join https://sam.fleetd.dev";

const REPOS: readonly StartRepo[] = [
  { owner: "sam-dev", name: "notes-api", pushed: "Today" },
  { owner: "sam-dev", name: "website", pushed: "Yesterday" },
  { owner: "sam-dev", name: "mobile", pushed: "Friday" },
  { owner: "inkwell-labs", name: "billing", pushed: "Nov 9" },
  { owner: "inkwell-labs", name: "design-system", pushed: "Oct 28" },
  { owner: "sam-dev", name: "dotfiles", pushed: "Sep 14" },
  { owner: "sam-dev", name: "advent-2025", pushed: "Dec 2025" },
];

const owner = { who: "owner", path: "cloud", team: "sam", merges: "people", start: { at: "todo" } } as const;
const self = { who: "owner", path: "self", team: "devbox", merges: "people", start: { at: "todo" } } as const;
const pick = { at: "pick", repos: REPOS, query: "" } as const;
const picked = { at: "picked", repo: "sam-dev/notes-api" } as const;
const open = { at: "open" } as const;
const claudeDone = { at: "done", what: "Your plan" } as const;
/** The model step, nothing connected yet on the cloud before paying: a plan's sign-in comes after the checkout. */
const model = { picked: "claude", claude: open, google: open, openai: open, xai: open, laterOk: true } as const;
const modelDone = { picked: "claude", claude: claudeDone, google: open, openai: open, xai: open } as const;
/** Self-hosted: Claude logged in on the workspace's machine. */
const selfModel = { picked: "claude", claude: { at: "done", what: "Logged in on devbox" }, google: open, openai: open, xai: open } as const;
const PLANS = [
  { key: "solo", name: "Solo", priceCents: 2000, creditsCents: 3000, agentsAtOnce: 25 },
  { key: "team", name: "Team", priceCents: 5000, creditsCents: 7500, agentsAtOnce: 100 },
  { key: "scale", name: "Scale", priceCents: 20000, creditsCents: 30000, agentsAtOnce: 300 },
] as const;
const buy = { at: "buy", plans: PLANS, picked: "solo", canBuy: true } as const;
/** Steps 1 and 2 done: the Start step open on fleetd's computers, not bought yet. */
const ready = { ...owner, repo: picked, model: modelDone } as const;
const machine = { at: "machine", machine: "devbox" } as const;

export const SAMPLES = {
  // 1. Pick a repo: one trip to GitHub first.
  repo: { ...owner, repo: { at: "github", github: { at: "todo" } }, model, run: buy },
  "repo-waiting": { ...owner, repo: { at: "github", github: { at: "waiting" } }, model, run: buy },
  // GitHub's page left without installing (Cancel, or the App's install declined): what GitHub said, and Connect again.
  "repo-declined": { ...owner, repo: { at: "github", github: { at: "todo", error: "Cancelled on GitHub: nothing was connected." } }, model, run: buy },
  // An organization's member asked its owner on GitHub: on without a repo meanwhile.
  "repo-requested": { ...owner, repo: { at: "github", github: { at: "requested" } }, model, run: buy },
  // ...then the repositories it reaches, newest push first.
  "repo-pick": { ...owner, repo: pick, model, run: buy },
  "repo-truncated": { ...owner, repo: { ...pick, truncated: true }, model, run: buy },
  "repo-none": { ...owner, repo: { at: "pick", repos: [], query: "", none: true }, model, run: buy },
  // Self-hosted: the machine's checkouts and gh's list; with gh logged out, only the machine's.
  "self-repo": { ...self, repo: { ...pick, local: true }, model: selfModel, run: machine },
  "self-repo-no-github": { ...self, repo: { ...pick, repos: REPOS.slice(0, 2), local: true, noGithub: true }, model: selfModel, run: machine },
  // 2. A model: Settings › AI's company rows (they read the workspace itself). On the cloud before paying, a plan's
  // sign-in comes after the checkout; a key being tested; bought, signed in on fleetd's computers.
  model: { ...owner, repo: picked, model, run: buy },
  "model-testing": { ...owner, repo: picked, model: { ...model, claude: { at: "open", testing: true } }, run: buy },
  "model-paid": { ...owner, repo: picked, model: { picked: "claude", claude: open, google: open, openai: open, xai: open }, run: { at: "fleetd", what: "Solo plan" } },
  // Self-hosted, nothing connected yet; and opened again with Change: Continue goes on with the one connected.
  "self-model": { ...self, repo: picked, model: { picked: "claude", claude: open, google: open, openai: open, xai: open }, run: machine },
  "self-model-connected": { ...self, repo: picked, model: { ...selfModel, open: true }, run: machine },
  // 3. Start: what happens, who merges, fleetd's computers' plans (Solo picked), and Subscribe and start.
  start: { ...ready, run: buy },
  "start-without-repo": { ...ready, repo: { at: "picked", repo: null }, run: buy },
  "start-fleetd-merges": { ...ready, merges: "fleetd", run: buy },
  "start-checkout": { ...ready, run: buy, start: { at: "checkout" } },
  // Bought for a business: Stripe asks its VAT number, name and address.
  "start-business": { ...ready, run: { ...buy, business: true } },
  // The model's sign-in left until after the checkout.
  "start-model-later": { ...ready, model: { ...model, picked: "google", later: "checkout" }, run: buy },
  // Back from Stripe: paid, its word on the way; or cancelled, nothing charged.
  "start-paid": { ...ready, run: { ...buy, back: "paid" } },
  "start-cancelled": { ...ready, run: { ...buy, back: "cancelled" } },
  // fleetd's computers stopped (credits ran out, the cap): why, in Billing's words.
  "start-held": { ...ready, run: { ...buy, message: "No credits left, so bots on fleetd's computers are stopped. Add credits or pick a plan." } },
  // A member who isn't an owner or admin can't buy.
  "start-member": { ...ready, run: { ...buy, canBuy: false } },
  // fleetd's computers bought already: Start.
  "start-paid-already": { ...ready, run: { at: "fleetd", what: "Solo plan" } },
  "start-adding": { ...ready, run: { at: "fleetd", what: "Solo plan" }, start: { at: "adding", what: "notes-api" } },
  "start-failed": { ...ready, run: { at: "fleetd", what: "Solo plan" }, start: { at: "todo", error: "fleetd's computers can't start right now, and fleetd has been told. Try again in a few minutes." } },
  // A computer of their own instead, free: its join line, then Start once it joined.
  "start-own": { ...ready, run: { at: "own", computer: { at: "line", line: LINE }, fleetd: true } },
  // Its model's sign-in left until the computer joins, with no repo: the model step's done line still fits beside its title.
  "start-own-later": { ...ready, repo: { at: "picked", repo: null }, model: { ...model, later: "computer" }, run: { at: "own", computer: { at: "line", line: LINE }, fleetd: true } },
  "start-own-ready": { ...ready, run: { at: "own", computer: { at: "ready", machine: "devbox" }, fleetd: true } },
  "start-own-offline": { ...ready, run: { at: "own", computer: { at: "offline", machine: "devbox" }, fleetd: true } },
  // Self-hosted: the workspace's own machine, the lead on Antigravity.
  "self-start": { ...self, repo: picked, model: { picked: "google", claude: open, google: { at: "done", what: "Signed in on devbox" }, openai: open, xai: open }, run: machine },
  // A teammate who joined inkwell: the team's bots, then their own GitHub.
  teammate: {
    who: "teammate",
    team: "inkwell",
    github: { at: "todo" },
    projects: [
      { key: "devbox/billing", name: "billing", line: "3 agents at work", busy: true },
      { key: "devbox/design-system", name: "design-system", line: "Quiet since Monday", busy: false },
      { key: "devbox/website", name: "website", line: "1 agent at work", busy: true },
    ],
  },
  "teammate-open": {
    who: "teammate",
    team: "inkwell",
    github: { at: "done", login: "ada-l" },
    projects: [
      { key: "devbox/billing", name: "billing", line: "3 agents at work", busy: true },
      { key: "devbox/design-system", name: "design-system", line: "Quiet since Monday", busy: false },
      { key: "devbox/website", name: "website", line: "1 agent at work", busy: true },
    ],
  },
} satisfies Record<string, StartView>;

export type SampleName = keyof typeof SAMPLES;

export const isSample = (name: string): name is SampleName => Object.hasOwn(SAMPLES, name);
