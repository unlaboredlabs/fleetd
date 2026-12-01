// Get started with sample data, each step of both paths, for the QA screens (qa/registry.ts, `#/start?sample=<name>`)
// and the tests: the page itself reads the hub's own state (state.ts).
import type { StartRepo, StartView } from "./model";
import { FLEETD_COMPUTERS } from "../../../shared/providers";

// The code as the cloud mints it: one long token, which the line has to wrap.
const LINE = "curl -fsSL https://fleetd.sh | sh -s -- --join https://sam.fleetd.dev --code fle_q7k4m2xdw9pt3vbn6hc8rj5ysa2ezu4gkf7lwo3xmd6ncp";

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
const pick = { at: "pick", repos: REPOS, query: "" } as const;
const picked = { at: "picked", repo: "sam-dev/notes-api" } as const;
const claudeOpen = { at: "account", provider: FLEETD_COMPUTERS } as const;
const claudeDone = { at: "done", what: "Claude subscription" } as const;
const PLANS = [
  { key: "solo", name: "Solo", priceCents: 2000, creditsCents: 3000, agentsAtOnce: 25 },
  { key: "team", name: "Team", priceCents: 5000, creditsCents: 7500, agentsAtOnce: 100 },
  { key: "scale", name: "Scale", priceCents: 20000, creditsCents: 30000, agentsAtOnce: 300 },
] as const;
const buy = { at: "buy", plans: PLANS, picked: "solo", canBuy: true } as const;
/** Steps 1 and 2 done: the Start step open on fleetd's computers, not bought yet. */
const ready = { ...owner, repo: picked, claude: claudeDone } as const;

export const SAMPLES = {
  // 1. Pick a repo: one trip to GitHub first.
  repo: { ...owner, repo: { at: "github", github: { at: "todo" } }, claude: claudeOpen, run: buy },
  "repo-waiting": { ...owner, repo: { at: "github", github: { at: "waiting" } }, claude: claudeOpen, run: buy },
  // GitHub's page left without installing (Cancel, or the App's install declined): what GitHub said, and Connect again.
  "repo-declined": { ...owner, repo: { at: "github", github: { at: "todo", error: "Cancelled on GitHub: nothing was connected." } }, claude: claudeOpen, run: buy },
  // An organization's member asked its owner on GitHub: on without a repo meanwhile.
  "repo-requested": { ...owner, repo: { at: "github", github: { at: "requested" } }, claude: claudeOpen, run: buy },
  // ...then the repositories it reaches, newest push first.
  "repo-pick": { ...owner, repo: pick, claude: claudeOpen, run: buy },
  "repo-truncated": { ...owner, repo: { ...pick, truncated: true }, claude: claudeOpen, run: buy },
  "repo-none": { ...owner, repo: { at: "pick", repos: [], query: "", none: true }, claude: claudeOpen, run: buy },
  // 2. Claude: a subscription's token (or the workspace's API key), pasted here.
  claude: { ...owner, repo: picked, claude: claudeOpen, run: buy },
  "claude-testing": { ...owner, repo: picked, claude: { ...claudeOpen, token: { busy: true, testing: true } }, run: buy },
  "claude-refused": { ...owner, repo: picked, claude: { ...claudeOpen, token: { error: "Claude refused this token: it expired or was revoked. Run claude setup-token again." } }, run: buy },
  "claude-key-refused": { ...owner, repo: picked, claude: { ...claudeOpen, key: { error: "invalid x-api-key" } }, run: buy },
  // ...or a computer of their own whose claude is logged out.
  "claude-login": { ...owner, repo: picked, claude: { at: "login", machine: "devbox", login: "start" }, run: { at: "own", computer: { at: "ready", machine: "devbox" }, fleetd: true } },
  "claude-code": { ...owner, repo: picked, claude: { at: "login", machine: "devbox", login: "code" }, run: { at: "own", computer: { at: "ready", machine: "devbox" }, fleetd: true } },
  // 3. Start: what happens, who merges, fleetd's computers' plans (Solo picked), and Subscribe and start.
  start: { ...ready, run: buy },
  "start-without-repo": { ...ready, repo: { at: "picked", repo: null }, run: buy },
  "start-fleetd-merges": { ...ready, merges: "fleetd", run: buy },
  "start-checkout": { ...ready, run: buy, start: { at: "checkout" } },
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
  "start-own-ready": { ...ready, run: { at: "own", computer: { at: "ready", machine: "devbox" }, fleetd: true } },
  "start-own-offline": { ...ready, run: { at: "own", computer: { at: "offline", machine: "devbox" }, fleetd: true } },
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
