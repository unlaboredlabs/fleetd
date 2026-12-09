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
const self = { who: "owner", path: "self", team: "devbox", merges: "people", start: { at: "todo" } } as const;
const pick = { at: "pick", repos: REPOS, query: "" } as const;
const picked = { at: "picked", repo: "sam-dev/notes-api" } as const;
const claudeOpen = { at: "account", provider: FLEETD_COMPUTERS, laterOk: true } as const;
const claudeDone = { at: "done", what: "Subscription" } as const;
const googleOpen = { at: "open", laterOk: true } as const;
/** Self-hosted: Google's sign-in on the workspace's own machine. */
const googleSignIn = { at: "open", signIn: { machine: "devbox", login: "start" } } as const;
const openaiSignIn = { at: "open", signIn: { machine: "devbox", login: "start" } } as const;
/** The model step, nothing connected yet on the cloud: Claude shown first. */
const model = { picked: "claude", claude: claudeOpen, google: googleOpen, openai: googleOpen } as const;
const modelDone = { picked: "claude", claude: claudeDone, google: googleOpen, openai: googleOpen } as const;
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
  "self-repo": { ...self, repo: { ...pick, local: true }, model: { picked: "claude", claude: { at: "done", what: "Logged in on devbox" }, google: googleSignIn, openai: openaiSignIn }, run: machine },
  "self-repo-no-github": { ...self, repo: { ...pick, repos: REPOS.slice(0, 2), local: true, noGithub: true }, model: { picked: "claude", claude: { at: "done", what: "Logged in on devbox" }, google: googleSignIn, openai: openaiSignIn }, run: machine },
  // 2. A model: Claude and Antigravity side by side. Claude: Sign in with Claude after the checkout, a pasted token
  // (testing, refused), or the workspace's API key.
  model: { ...owner, repo: picked, model, run: buy },
  "model-claude-testing": { ...owner, repo: picked, model: { ...model, claude: { ...claudeOpen, token: { busy: true, testing: true } } }, run: buy },
  "model-claude-refused": { ...owner, repo: picked, model: { ...model, claude: { ...claudeOpen, token: { error: "Claude refused this token: it expired or was revoked. Run claude setup-token again." } } }, run: buy },
  "model-claude-key-refused": { ...owner, repo: picked, model: { ...model, claude: { ...claudeOpen, key: { error: "Claude refused this key: it isn't a valid API key. Copy the key again from the Claude Console." } } }, run: buy },
  // ...Sign in with Claude on fleetd's computers, once bought.
  "model-claude-signin": { ...owner, repo: picked, model: { ...model, claude: { at: "account", provider: FLEETD_COMPUTERS, signIn: { machine: FLEETD_COMPUTERS, login: "start" } } }, run: { at: "fleetd", what: "Solo plan" } },
  // ...or a computer of their own whose claude is logged out.
  "model-claude-login": { ...owner, repo: picked, model: { ...model, claude: { at: "login", machine: "devbox", login: "start" } }, run: { at: "own", computer: { at: "ready", machine: "devbox" }, fleetd: true } },
  "model-claude-code": { ...owner, repo: picked, model: { ...model, claude: { at: "login", machine: "devbox", login: "code" } }, run: { at: "own", computer: { at: "ready", machine: "devbox" }, fleetd: true } },
  // Antigravity on the cloud before paying: the Gemini key, or Google's sign-in after the checkout.
  "model-google": { ...owner, repo: picked, model: { ...model, picked: "google" }, run: buy },
  "model-google-testing": { ...owner, repo: picked, model: { ...model, picked: "google", google: { ...googleOpen, key: { busy: true, testing: true } } }, run: buy },
  "model-google-refused": { ...owner, repo: picked, model: { ...model, picked: "google", google: { ...googleOpen, key: { error: "Google refused the key (HTTP 400): API key not valid. Please pass a valid API key." } } }, run: buy },
  // Self-hosted: Google's sign-in on the workspace's machine, then the code its page shows.
  "model-openai": { ...owner, repo: picked, model: { ...model, picked: "openai" }, run: buy },
  "self-model-openai": { ...self, repo: picked, model: { picked: "openai", claude: { at: "login", machine: "devbox", login: "start" }, google: googleSignIn, openai: openaiSignIn }, run: machine },
  "self-model-openai-code": { ...self, repo: picked, model: { picked: "openai", claude: { at: "login", machine: "devbox", login: "start" }, google: googleSignIn, openai: { at: "open", signIn: { machine: "devbox", login: "code", url: "https://auth.openai.com/oauth/authorize" } } }, run: machine },
  "self-model-openai-done": { ...self, repo: picked, model: { picked: "openai", open: true, claude: { at: "login", machine: "devbox", login: "start" }, google: googleSignIn, openai: { at: "done", what: "Your ChatGPT Plus" } }, run: machine },
  "self-model-google": { ...self, repo: picked, model: { picked: "google", claude: { at: "login", machine: "devbox", login: "start" }, google: googleSignIn, openai: openaiSignIn }, run: machine },
  "self-model-google-code": { ...self, repo: picked, model: { picked: "google", claude: { at: "login", machine: "devbox", login: "start" }, google: { at: "open", signIn: { machine: "devbox", login: "code", url: "https://accounts.google.com/o/oauth2/auth" } }, openai: openaiSignIn }, run: machine },
  // Already signed in on the machine: the step opened again shows it, and Use takes it.
  "self-model-connected": { ...self, repo: picked, model: { picked: "google", open: true, claude: { at: "done", what: "Logged in on devbox" }, google: { at: "done", what: "Signed in on devbox" }, openai: openaiSignIn }, run: machine },
  // 3. Start: what happens, who merges, fleetd's computers' plans (Solo picked), and Subscribe and start.
  start: { ...ready, run: buy },
  "start-without-repo": { ...ready, repo: { at: "picked", repo: null }, run: buy },
  "start-fleetd-merges": { ...ready, merges: "fleetd", run: buy },
  "start-checkout": { ...ready, run: buy, start: { at: "checkout" } },
  // Bought for a business: Stripe asks its VAT number, name and address.
  "start-business": { ...ready, run: { ...buy, business: true } },
  // The model's sign-in left until after the checkout.
  "start-model-later": { ...ready, model: { ...model, picked: "google", later: true }, run: buy },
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
  // Self-hosted: the workspace's own machine, the lead on Antigravity.
  "self-start": { ...self, repo: picked, model: { picked: "google", claude: { at: "login", machine: "devbox", login: "start" }, google: { at: "done", what: "Signed in on devbox" }, openai: openaiSignIn }, run: machine },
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
