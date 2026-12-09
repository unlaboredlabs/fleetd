// Get started (model.ts): one page, the bot and a line of what fleetd is about to do for the person, then three steps,
// one open at a time: a repo, a model (Claude or Antigravity, side by side), Start. A step done is its title and what it ended on, one still to come its
// title alone. Nothing to read at rest but the open step's own words; a command only where nothing else can do it
// (a computer of the person's own joining; `claude setup-token` only behind Claude's Paste a token instead). Skip for now goes to the app; the
// You menu keeps a quiet Finish setting up until no step is left. Opened again with every step done, it says Back to
// the app.
import { settingsPath } from "../../../shared/settingsPages";
import { Check, Plus, Search } from "lucide-react";
import { useState, type ReactNode } from "react";
import { ANTHROPIC_ENDPOINT, endpointToSave } from "../../../shared/claudeEndpoint";
import { Bot, Button, copyText, cx, Field, Input, InlineCode, SecretInput, Segmented, StateGlyph, Switch, Text } from "../../ui";
import { NEW_BOT_MERGES, NEW_BOT_MERGES_SWITCH } from "../settings/whoMergesModel";
import { KEY_PLACEHOLDER, SETUP_TOKEN, TOKEN_PLACEHOLDER } from "../settings/claudeModel";
import { SignInWaitBar, useSignInWait } from "../settings/SignInWait";
import { PlanSignIn } from "../settings/aiSignIn";
import { RUNNER_ID } from "../../../shared/providers";
import { WHY_COMPUTER } from "../../../shared/signInWait";
import {
  botOf,
  currentStep,
  modelWhat,
  PROVIDER_NAMES,
  matching,
  dollars,
  repoWords,
  runReady,
  stepDone,
  stepsLeft,
  stepsOf,
  type ClaudeStep,
  type ComputerStep,
  type GithubStep,
  type GoogleStep,
  type OpenaiStep,
  type KeyState,
  type ModelProvider,
  type ModelStep,
  type RepoStep,
  type RunStep,
  type SignIn,
  type StartView,
  type StepId,
  type TeamProject,
} from "./model";
import s from "./start.module.css";
import { onWeb } from "../../src/web";

/** GitHub's trip under way: the web app's tab leaves for it; the desktop app waits on the browser. */
const githubWait = () => (onWeb() ? "Opening GitHub…" : "Waiting for GitHub…");

export interface StartActions {
  readonly onCopy?: (line: string) => void;
  /** The desktop app's Connect this computer: a terminal opens, installs fleetd and joins this workspace. */
  readonly onConnectHere?: () => void;
  /** Hosted sandboxes that didn't get ready: their provider's key tested again, and the wait started over. */
  readonly onHostedRetry?: () => void;
  readonly onClaudeLogin?: () => void;
  readonly onClaudeCode?: (code: string) => void;
  /** The person's Claude subscription, by the token `claude setup-token` prints: sealed, then tested. */
  readonly onClaudeToken?: (token: string) => void;
  /** The workspace's API key, sealed to every machine, with the endpoint the workspace keeps (none for Anthropic's own). */
  readonly onClaudeKey?: (endpoint: string | undefined, key: string) => void;
  /** Google's sign-in on the computer agents run on (Antigravity's own login), then the code its page shows. */
  readonly onGoogleSignIn?: () => void;
  readonly onGoogleCode?: (code: string) => void;
  /** The workspace's Gemini API key: sealed to every machine, then tested with Google. */
  readonly onGeminiKey?: (key: string) => void;
  /** The person's own ChatGPT sign-in through fx.sh, then the address its page ends on. */
  readonly onOpenaiSignIn?: () => void;
  readonly onOpenaiCode?: (code: string) => void;
  /** The workspace's OpenAI key, with an endpoint of its own (none for OpenAI's), sealed to every machine, then tested. */
  readonly onOpenaiKey?: (endpoint: string | undefined, key: string) => void;
  /** A provider picked in the model step. */
  readonly onModel?: (provider: ModelProvider) => void;
  /** A provider already connected, used: the step ticks with it. */
  readonly onModelUse?: (provider: ModelProvider) => void;
  /** The model step opened again, to pick the other provider. */
  readonly onModelChange?: () => void;
  /** On the cloud before paying: sign in after Start's checkout. */
  readonly onModelLater?: () => void;
  readonly onGithub?: () => void;
  /** GitHub's install page again, to choose the repositories fleetd's App reaches. */
  readonly onGithubRepos?: () => void;
  readonly onQuery?: (query: string) => void;
  /** A repo picked (`owner/name`), or null: start without one. */
  readonly onPick?: (repo: string | null) => void;
  /** Back to the repo step, to pick another. */
  readonly onRepoChange?: () => void;
  /** A plan picked in the Start step (its key). */
  readonly onPlan?: (key: string) => void;
  /** Bought for a business (Stripe asks its VAT number and address), or as a person. */
  readonly onBusiness?: (business: boolean) => void;
  /** A computer of the person's own instead of fleetd's computers, or back. */
  readonly onOwn?: (own: boolean) => void;
  /** Who merges the new bot's PRs, flipped on the Start step's line. */
  readonly onMerges?: (merges: "people" | "fleetd") => void;
  /** Start: the bot made from the repo (Stripe's checkout first, when nothing is bought yet). */
  readonly onStart?: () => void;
  readonly onOpen?: (project: string) => void;
  readonly onEmpty?: () => void;
  readonly onSkip?: () => void;
}

const TITLES: Record<StepId, string> = { repo: "Pick a repo", model: "Connect a model", start: "Start", github: "Connect GitHub", project: "Open a bot" };

export function StartPage({ view, actions = {} }: { view: StartView; actions?: StartActions }) {
  const open = currentStep(view);
  const steps = stepsOf(view);
  return (
    <div className={s.screen} data-screen={`start.${open}`}>
      <div className={s.column}>
        <div className={s.head}>
          <Bot state={botOf(view)} size={64} />
          <Text as="h1" size="xl" strong className={s.title}>
            {view.who === "owner" ? "Get started" : `Welcome to ${view.team}`}
          </Text>
          {view.who === "owner" ? (
            <Text as="p" tone="quiet" className={s.lead}>
              Pick a repo, and its lead tells you what it would do first.
            </Text>
          ) : null}
        </div>
        <ol className={s.steps}>
          {steps.map((step, i) => (
            <Step key={step} n={i + 1} id={step} view={view} open={step === open} actions={actions} />
          ))}
        </ol>
        {/* Either way on is the app as it is, set up later: the You menu's Finish setting up comes back here. */}
        <div className={s.foot}>
          <Button variant="quiet" onClick={actions.onSkip}>
            {stepsLeft(view) === 0 ? "Back to the app" : "Skip for now"}
          </Button>
        </div>
      </div>
    </div>
  );
}

function Step({ n, id, view, open, actions }: { n: number; id: StepId; view: StartView; open: boolean; actions: StartActions }) {
  const done = stepDone(view, id);
  return (
    <li className={cx(s.step, open && s.open)} data-step={id} aria-current={open ? "step" : undefined}>
      <div className={s.stepHead}>
        <span className={cx(s.mark, done && s.markDone, open && s.markOpen)} aria-hidden>
          {done ? <Check size={12} strokeWidth={2.5} /> : n}
        </span>
        <Text strong={open} tone={done || open ? "default" : "quiet"} className={s.stepTitle}>
          {TITLES[id]}
        </Text>
        {!open ? <Ended id={id} view={view} actions={actions} /> : null}
      </div>
      {open ? <div className={s.body}>{body(id, view, actions)}</div> : null}
    </li>
  );
}

/** What a step done ended on, quiet at its row's end. */
function Ended({ id, view, actions }: { id: StepId; view: StartView; actions: StartActions }) {
  if (view.who === "owner") {
    if (id === "repo" && view.repo.at === "picked") {
      return (
        <span className={s.ended}>
          <Text tone="quiet">{view.repo.repo ?? "No repo"}</Text>
          <Button variant="link" onClick={actions.onRepoChange}>
            Change
          </Button>
        </span>
      );
    }
    if (id === "model" && (stepDone(view, id) || view.model.later === true)) {
      return (
        <span className={s.ended}>
          <Text tone="quiet">{view.model.later === true ? `${PROVIDER_NAMES[view.model.picked]} · sign in after you subscribe` : modelWhat(view.model)}</Text>
          <Button variant="link" onClick={actions.onModelChange}>
            Change
          </Button>
        </span>
      );
    }
    return null;
  }
  if (id === "github" && view.github.at === "done") return <Text tone="quiet">{view.github.login}</Text>;
  if (id === "github" && view.github.at === "requested") return <Text tone="quiet">Asked an owner on GitHub</Text>;
  if (id === "github" && view.github.at === "waiting") return <Text tone="quiet">{githubWait()}</Text>;
  if (id === "github") {
    return (
      <Button icon={<GithubMark />} onClick={actions.onGithub}>
        Connect
      </Button>
    );
  }
  return null;
}

function body(id: StepId, view: StartView, actions: StartActions): ReactNode {
  if (view.who === "teammate") return id === "github" ? <Github step={view.github} actions={actions} /> : <Projects projects={view.projects} actions={actions} />;
  if (id === "repo") return <Repo step={view.repo} actions={actions} />;
  if (id === "model") return <Model step={view.model} actions={actions} />;
  return <Start view={view} actions={actions} />;
}

// ── 1. Repo ──────────────────────────────────────────────────────────────────────────────────────────────────────

function Repo({ step, actions }: { step: RepoStep; actions: StartActions }) {
  if (step.at === "github") return <Github step={step.github} actions={actions} withoutRepo />;
  if (step.at === "picked") return null;
  const shown = matching(step.repos, step.query).slice(0, 6);
  return (
    <>
      {step.repos.length <= 6 ? null : (
        <label className={s.find}>
          <Search size={14} aria-hidden />
          <Input placeholder="Find a repository" aria-label="Find a repository" value={step.query} onChange={(e) => actions.onQuery?.(e.target.value)} autoComplete="off" />
        </label>
      )}
      {step.loading === true ? (
        <Waiting>Reading your repositories</Waiting>
      ) : step.problem !== undefined ? (
        <span role="alert">
          <Text size="sm" tone="danger">
            {step.problem}
          </Text>
        </span>
      ) : step.none === true && step.local === true ? (
        <Text as="p" tone="quiet">
          No repositories on this machine yet, and the GitHub CLI lists none. Clone one into ~/src, or start without one.
        </Text>
      ) : step.none === true ? (
        <div className={s.none}>
          <Text tone="quiet">fleetd&apos;s GitHub App can&apos;t see any of your repositories yet.</Text>
          <Button variant="link" onClick={actions.onGithubRepos}>
            Choose repositories
          </Button>
        </div>
      ) : null}
      <ul className={s.list}>
        {shown.map((r) => (
          <li key={`${r.owner}/${r.name}`}>
            <button type="button" className={s.row} onClick={() => actions.onPick?.(`${r.owner}/${r.name}`)}>
              <span className={s.repo}>
                <span className={s.owner}>{`${r.owner}/`}</span>
                {r.name}
              </span>
              <Text size="xs" tone="quiet" tabular>
                {r.pushed}
              </Text>
            </button>
          </li>
        ))}
        <li>
          <button type="button" className={s.row} onClick={() => actions.onPick?.(null)}>
            <span className={s.empty}>
              <Plus size={14} aria-hidden />
              Start without a repo
            </span>
          </button>
        </li>
      </ul>
      {step.local === true && step.noGithub === true ? (
        <Text as="p" size="sm" tone="quiet">
          {`GitHub isn't connected, so only this machine's repos are listed. It's needed before the first PR: ${settingsPath(false, "GitHub")}.`}
        </Text>
      ) : null}
      {step.truncated === true ? (
        <Text as="p" size="sm" tone="quiet">
          Only your most recently pushed repositories are listed.
        </Text>
      ) : step.none === true || step.loading === true || step.local === true ? null : (
        <div>
          <Button variant="link" onClick={actions.onGithubRepos}>
            Not listed? Choose more on GitHub
          </Button>
        </div>
      )}
    </>
  );
}

function Github({ step, actions, withoutRepo = false }: { step: GithubStep; actions: StartActions; withoutRepo?: boolean }) {
  // This tab leaves for GitHub's page and comes back here: the button says so while it goes.
  const going = step.at === "waiting";
  if (step.at === "requested") {
    return (
      <>
        <Text as="p" tone="quiet">
          You asked an owner on GitHub to install fleetd. Its repos show here once they approve.
        </Text>
        {withoutRepo ? <WithoutRepo actions={actions} /> : null}
      </>
    );
  }
  return (
    <>
      <Text as="p" tone="quiet">
        Choose on GitHub which repositories fleetd may work on. You come straight back here.
      </Text>
      {step.at === "todo" && step.error !== undefined ? (
        <span role="alert">
          <Text size="sm" tone="danger">
            {step.error}
          </Text>
        </span>
      ) : null}
      <div className={s.actions}>
        <Button variant="primary" size="md" icon={<GithubMark />} disabled={going} onClick={actions.onGithub}>
          {going ? githubWait() : "Connect GitHub"}
        </Button>
        {withoutRepo ? (
          <Button variant="quiet" size="md" disabled={going} onClick={() => actions.onPick?.(null)}>
            Start without a repo
          </Button>
        ) : null}
      </div>
    </>
  );
}

function WithoutRepo({ actions }: { actions: StartActions }) {
  return (
    <div className={s.actions}>
      <Button variant="quiet" size="md" onClick={() => actions.onPick?.(null)}>
        Start without a repo
      </Button>
    </div>
  );
}

// ── 2. Model ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Each provider's card: who makes it, and what it runs in. */
const PROVIDER_LINES: Record<ModelProvider, string> = { claude: "Anthropic · Claude Code", google: "Google · Gemini", openai: "GPT · fx.sh" };

/**
 * The model the agents think with: Claude and Antigravity side by side as two equal cards, the picked one's ways in
 * under them. A provider already connected says so on its card, and Use takes it; the step ticks only once the
 * picked one reaches the agents (each way in is tested first).
 */
function Model({ step, actions }: { step: ModelStep; actions: StartActions }) {
  const providers: readonly ModelProvider[] = ["claude", "google", "openai"];
  const own = step[step.picked];
  return (
    <>
      <div className={cx(s.plans, s.providers)} role="radiogroup" aria-label="Model">
        {providers.map((p) => {
          const connected = step[p].at === "done";
          return (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={step.picked === p}
              className={cx(s.plan, step.picked === p && s.planOn)}
              data-provider={p}
              onClick={() => actions.onModel?.(p)}
            >
              <span className={s.planHead}>
                <Text strong>{PROVIDER_NAMES[p]}</Text>
                {connected ? <Check size={14} strokeWidth={2.5} className={s.ok} aria-label="Connected" /> : null}
              </span>
              <Text size="sm" tone="quiet">
                {PROVIDER_LINES[p]}
              </Text>
            </button>
          );
        })}
      </div>
      {own.at === "done" ? (
        <>
          <Joined>{own.what}</Joined>
          <div className={s.actions}>
            <Button variant="primary" size="md" onClick={() => actions.onModelUse?.(step.picked)}>
              {`Use ${PROVIDER_NAMES[step.picked]}`}
            </Button>
          </div>
        </>
      ) : step.picked === "claude" ? (
        <Claude step={step.claude} actions={actions} />
      ) : step.picked === "google" ? (
        <Google step={step.google} actions={actions} />
      ) : (
        <Openai step={step.openai} actions={actions} />
      )}
    </>
  );
}

/** Sign in after Start's checkout: the cloud's sign-ins run on fleetd's computers, bought there. */
function Later({ actions }: { actions: StartActions }) {
  return (
    <div>
      <Button variant="link" onClick={actions.onModelLater}>
        No terminal? Sign in after you subscribe
      </Button>
    </div>
  );
}

/**
 * Claude: the person's own Claude, by Sign in with Claude (Settings › AI's own control, on fleetd's computers once
 * bought; before that, after Start's checkout), a pasted token as the fallback, or the workspace's API key; a computer
 * whose claude is logged out logs in from here instead. Claude only ever runs inside Claude Code.
 */
function Claude({ step, actions }: { step: ClaudeStep; actions: StartActions }) {
  // A key saved and not working yet opens on it, with its Test's words.
  const [way, setWay] = useState<"key" | "own">(step.at === "account" && step.key !== undefined && step.token === undefined ? "key" : "own");
  // Paste a token instead: open while a token is being saved or was refused, or where no sign-in can run yet nor later.
  const [pasting, setPasting] = useState(step.at === "account" && step.token !== undefined);
  const [signing, setSigning] = useState(false);
  if (step.at === "wait") return <Waiting>Waiting for the workspace&apos;s computer</Waiting>;
  if (step.at === "done") return null;
  if (step.at === "key") return <ClaudeKey state={step.key} actions={actions} />;
  const own = { value: "own" as const, label: step.at === "login" ? "Claude login" : "Subscription" };
  const key = { value: "key" as const, label: "API key" };
  return (
    <>
      <Segmented label="How agents reach Claude" options={[own, key]} value={way} onChange={setWay} />
      {way === "key" ? (
        <ClaudeKey state={step.key} actions={actions} />
      ) : step.at === "login" ? (
        <Login step={step} provider="claude" actions={actions} />
      ) : pasting || (step.signIn === undefined && step.laterOk !== true) ? (
        <>
          <Token state={step.token} actions={actions} />
          {step.signIn === true || step.laterOk === true ? (
            <div>
              <Button variant="link" onClick={() => setPasting(false)}>
                Sign in with Claude instead
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <>
          {signing && step.signIn === true ? (
            <PlanSignIn provider="claude" machineId={RUNNER_ID} onDone={() => setSigning(false)} />
          ) : (
            <div className={s.actions}>
              <Button variant="primary" size="md" onClick={step.signIn === true ? () => setSigning(true) : actions.onModelLater}>
                {step.signIn === true ? "Sign in with Claude" : "Sign in with Claude after you subscribe"}
              </Button>
            </div>
          )}
          <div>
            <Button variant="link" onClick={() => setPasting(true)}>
              Paste a token instead
            </Button>
          </div>
        </>
      )}
    </>
  );
}

/**
 * Antigravity: Google's sign-in on the computer agents run on (Antigravity's own login, which answers a code to paste
 * here), or the workspace's Gemini API key. Antigravity only ever runs in its own CLI.
 */
function Google({ step, actions }: { step: GoogleStep; actions: StartActions }) {
  const [way, setWay] = useState<"signin" | "key">(step.at === "open" && (step.signIn === undefined || step.key !== undefined) ? "key" : "signin");
  if (step.at === "wait") return <Waiting>Asking the workspace&apos;s computers about Google</Waiting>;
  if (step.at === "done") return null;
  const signIn = step.signIn;
  if (signIn === undefined) {
    return (
      <>
        <GeminiKey state={step.key} actions={actions} />
        {step.laterOk === true ? <Later actions={actions} /> : null}
      </>
    );
  }
  return (
    <>
      <Segmented
        label="How agents reach Google"
        options={[
          { value: "signin" as const, label: "Google sign-in" },
          { value: "key" as const, label: "Gemini API key" },
        ]}
        value={way}
        onChange={setWay}
      />
      {way === "key" ? <GeminiKey state={step.key} actions={actions} /> : <Login step={signIn} provider="google" actions={actions} />}
    </>
  );
}

/**
 * OpenAI: the person's own ChatGPT sign-in (fx.sh's, kept on a computer agents run on for them alone; a lead runs on the
 * workspace owner's while the workspace has no key), or the workspace's OpenAI key. OpenAI only ever runs in fx.sh.
 */
function Openai({ step, actions }: { step: OpenaiStep; actions: StartActions }) {
  const [way, setWay] = useState<"signin" | "key">(step.at === "open" && (step.signIn === undefined || step.key !== undefined) ? "key" : "signin");
  if (step.at === "wait") return <Waiting>Asking the workspace&apos;s computers about OpenAI</Waiting>;
  if (step.at === "done") return null;
  const signIn = step.signIn;
  if (signIn === undefined) {
    return (
      <>
        <OpenaiKey state={step.key} actions={actions} />
        {step.laterOk === true ? <Later actions={actions} /> : null}
      </>
    );
  }
  return (
    <>
      <Segmented
        label="How agents reach OpenAI"
        options={[
          { value: "signin" as const, label: "ChatGPT sign-in" },
          { value: "key" as const, label: "OpenAI API key" },
        ]}
        value={way}
        onChange={setWay}
      />
      {way === "key" ? <OpenaiKey state={step.key} actions={actions} /> : <Login step={signIn} provider="openai" actions={actions} />}
    </>
  );
}

/** Where an OpenAI key comes from. */
const OPENAI_KEYS = "https://platform.openai.com/api-keys";

/** The workspace's OpenAI key; OpenAI's own endpoint unless another is asked for (an OpenAI-compatible one). */
function OpenaiKey({ state, actions }: { state: KeyState | undefined; actions: StartActions }) {
  const [endpoint, setEndpoint] = useState("");
  const [other, setOther] = useState(false);
  const [key, setKey] = useState("");
  const busy = state?.busy === true;
  return (
    <form
      className={s.keyForm}
      onSubmit={(e) => {
        e.preventDefault();
        actions.onOpenaiKey?.(endpoint.trim() === "" ? undefined : endpoint.trim(), key);
      }}
    >
      <Text as="p" tone="quiet">
        {"Make one on "}
        <Button variant="link" onClick={() => void window.fleetd.openExternal(OPENAI_KEYS)}>
          platform.openai.com
        </Button>
        {" and paste it here."}
      </Text>
      {other ? (
        <Field label="Endpoint">
          <Input
            mono
            aria-label="Endpoint"
            value={endpoint}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            placeholder="https://api.openai.com/v1"
            onChange={(e) => setEndpoint(e.target.value)}
          />
        </Field>
      ) : null}
      <Field label="OpenAI API key">
        <SecretInput mono aria-label="OpenAI API key" value={key} disabled={busy} placeholder="sk-…" onChange={(e) => setKey(e.target.value)} />
      </Field>
      <Problem>{state?.error}</Problem>
      <div className={s.actions}>
        <Button type="submit" variant="primary" size="md" disabled={busy || key.trim() === ""}>
          {state?.testing === true ? "Testing…" : busy ? "Saving…" : "Connect"}
        </Button>
        {other ? null : (
          <Button variant="quiet" size="md" disabled={busy} onClick={() => setOther(true)}>
            Another endpoint
          </Button>
        )}
      </div>
    </form>
  );
}

/** Where a Gemini key comes from. */
const AI_STUDIO_KEYS = "https://aistudio.google.com/apikey";

/** The workspace's Gemini API key, from Google AI Studio: sealed to every machine, then tested with Google. */
function GeminiKey({ state, actions }: { state: KeyState | undefined; actions: StartActions }) {
  const [key, setKey] = useState("");
  const busy = state?.busy === true;
  return (
    <form
      className={s.keyForm}
      onSubmit={(e) => {
        e.preventDefault();
        actions.onGeminiKey?.(key);
      }}
    >
      <Text as="p" tone="quiet">
        {"Make one in "}
        <Button variant="link" onClick={() => void window.fleetd.openExternal(AI_STUDIO_KEYS)}>
          Google AI Studio
        </Button>
        {" and paste it here."}
      </Text>
      <Field label="Gemini API key">
        <SecretInput mono aria-label="Gemini API key" value={key} disabled={busy} placeholder="AIza…" onChange={(e) => setKey(e.target.value)} />
      </Field>
      <Problem>{state?.error}</Problem>
      <div className={s.actions}>
        <Button type="submit" variant="primary" size="md" disabled={busy || key.trim() === ""}>
          {state?.testing === true ? "Testing…" : busy ? "Saving…" : "Connect"}
        </Button>
      </div>
    </form>
  );
}

/** The person's Claude subscription: one command where Claude Code is, then its token pasted here. */
function Token({ state, actions }: { state: KeyState | undefined; actions: StartActions }) {
  const [token, setToken] = useState("");
  const busy = state?.busy === true;
  return (
    <form
      className={s.keyForm}
      onSubmit={(e) => {
        e.preventDefault();
        actions.onClaudeToken?.(token);
      }}
    >
      <Text as="p" tone="quiet">
        In a terminal with Claude Code, run <InlineCode>{SETUP_TOKEN}</InlineCode> and paste the token it prints.
      </Text>
      <Field label="Token">
        <SecretInput mono aria-label="Token" value={token} disabled={busy} placeholder={TOKEN_PLACEHOLDER} onChange={(e) => setToken(e.target.value)} />
      </Field>
      <Problem>{state?.error}</Problem>
      <div className={s.actions}>
        <Button type="submit" variant="primary" size="md" disabled={busy || token.trim() === ""}>
          {state?.testing === true ? "Testing…" : busy ? "Connecting…" : "Connect"}
        </Button>
      </div>
    </form>
  );
}

/** The workspace's API key; Anthropic's own endpoint unless another is asked for. */
function ClaudeKey({ state, actions }: { state: KeyState | undefined; actions: StartActions }) {
  const [endpoint, setEndpoint] = useState(ANTHROPIC_ENDPOINT);
  const [other, setOther] = useState(false);
  const [key, setKey] = useState("");
  const busy = state?.busy === true;
  return (
    <form
      className={s.keyForm}
      onSubmit={(e) => {
        e.preventDefault();
        actions.onClaudeKey?.(endpointToSave(endpoint), key);
      }}
    >
      {other ? (
        <Field label="Endpoint">
          <Input mono aria-label="Endpoint" value={endpoint} disabled={busy} autoComplete="off" spellCheck={false} onChange={(e) => setEndpoint(e.target.value)} />
        </Field>
      ) : null}
      <Field label="API key">
        <SecretInput mono aria-label="API key" value={key} disabled={busy} placeholder={KEY_PLACEHOLDER} onChange={(e) => setKey(e.target.value)} />
      </Field>
      <Problem>{state?.error}</Problem>
      <div className={s.actions}>
        <Button type="submit" variant="primary" size="md" disabled={busy || key.trim() === ""}>
          {state?.testing === true ? "Testing…" : busy ? "Saving…" : "Connect"}
        </Button>
        {other ? null : (
          <Button variant="quiet" size="md" disabled={busy} onClick={() => setOther(true)}>
            Another endpoint
          </Button>
        )}
      </div>
    </form>
  );
}

/** A provider's own sign-in on a computer, in its words: Claude's login or Google's. */
const SIGN_IN_WORDS: Record<ModelProvider, { readonly who: string; readonly start: string; readonly page: string }> = {
  claude: { who: "Claude", start: "Log in to Claude", page: "Claude's sign-in page" },
  google: { who: "Google", start: "Sign in with Google", page: "Google's sign-in page" },
  openai: { who: "ChatGPT", start: "Sign in with ChatGPT", page: "ChatGPT's sign-in page" },
};

/** Each provider's sign-in, started and finished. */
const signInActions = (provider: ModelProvider, actions: StartActions) =>
  provider === "claude"
    ? { start: actions.onClaudeLogin, finish: actions.onClaudeCode }
    : provider === "google"
      ? { start: actions.onGoogleSignIn, finish: actions.onGoogleCode }
      : { start: actions.onOpenaiSignIn, finish: actions.onOpenaiCode };

/** What the sign-in is for, before it starts. */
const SIGN_IN_LINES: Record<ModelProvider, (machine: string) => string> = {
  claude: (m) => `Log in to Claude on ${m}, so its agents can work.`,
  google: (m) => `Sign in to Google on ${m}, so its agents can run Antigravity.`,
  openai: () => "Sign in with your ChatGPT subscription, so agents run on it. It is kept for your work alone.",
};

/** A provider's sign-in on a computer (its own CLI's login): Sign in, its page, then the code it shows. */
function Login({ step, provider, actions }: { step: SignIn; provider: ModelProvider; actions: StartActions }) {
  const [code, setCode] = useState("");
  const words = SIGN_IN_WORDS[provider];
  const { start, finish } = signInActions(provider, actions);
  // ChatGPT's page ends on an address on the computer that started the sign-in, which doesn't load here: that address,
  // pasted whole, finishes it.
  const address = provider === "openai";
  const computer = step.computer === true;
  const wait = useSignInWait(step.login === "starting", words.who, step.server === true ? "server" : computer ? "computer" : "machine");
  return step.login === "start" || step.login === "starting" ? (
    <>
      <Text as="p" tone="quiet">
        {computer ? `${SIGN_IN_LINES[provider](step.machine)} ${WHY_COMPUTER}` : SIGN_IN_LINES[provider](step.machine)}
      </Text>
      <Problem>{step.error}</Problem>
      <div className={s.actions}>
        <Button variant="primary" size="md" disabled={step.login === "starting"} onClick={start}>
          {step.error === undefined ? words.start : "Try again"}
        </Button>
      </div>
      {wait !== undefined ? <SignInWaitBar wait={wait} why={false} label /> : null}
    </>
  ) : (
    <>
      <Text as="p" tone="quiet">
        {address
          ? `${step.opened === false ? `The browser didn't open ${words.page}. Open it and sign in.` : "Sign in on the page that opened."} Your browser then ends on a page that doesn't load: copy its whole address and paste it here.`
          : step.opened === false
            ? `The browser didn't open ${words.page}. Open it, sign in, then paste the code it shows.`
            : "Sign in on the page that opened, then paste the code it shows."}
      </Text>
      <form
        className={s.codeRow}
        onSubmit={(e) => {
          e.preventDefault();
          finish?.(code);
        }}
      >
        <Input
          mono
          aria-label={address ? "The address your browser ends on" : `Code from ${words.who}`}
          placeholder={address ? "http://localhost:1455/auth/callback?code=…" : "Code"}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          autoComplete="off"
        />
        <Button type="submit" variant="primary" size="md" disabled={step.login === "checking"}>
          {step.login === "checking" ? "Signing in…" : "Sign in"}
        </Button>
      </form>
      <div>
        <Button variant="link" className={s.again} onClick={start}>
          {step.opened === false ? "Open the sign-in page" : "Open the page again"}
        </Button>
      </div>
    </>
  );
}

// ── 3. Start ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** What Start does, who merges, where it runs, and the one button: fleetd's computers bought on the way when needed. */
function Start({ view, actions }: { view: Extract<StartView, { who: "owner" }>; actions: StartActions }) {
  const { run, start } = view;
  const repo = view.repo.at === "picked" ? view.repo.repo : null;
  const adding = start.at === "adding";
  const checkout = start.at === "checkout";
  const buying = run.at === "buy";
  const confirming = buying && run.back === "paid";
  const blocked = (buying && !run.canBuy) || (run.at === "own" && !runReady(run));
  return (
    <>
      <Text as="p">{repo === null ? "Its lead starts in a folder of its own. Tell it what you'd like to build." : `Its lead reads ${repoWords(repo)} and tells you what it would do first.`}</Text>
      <Merges merges={view.merges} actions={actions} />
      <Run run={run} actions={actions} />
      <Problem>{start.at === "todo" ? start.error : undefined}</Problem>
      {adding ? (
        <Waiting glyph="working">{`Starting ${start.what}`}</Waiting>
      ) : confirming ? (
        <Waiting>Confirming your payment with Stripe</Waiting>
      ) : blocked ? null : (
        <div className={s.actions}>
          <Button variant="primary" size="md" disabled={checkout} onClick={actions.onStart}>
            {checkout ? "Opening checkout…" : buying ? "Subscribe and start" : "Start"}
          </Button>
          {buying ? (
            <Button variant="quiet" size="md" disabled={checkout} onClick={() => actions.onOwn?.(true)}>
              Use my own computer, free
            </Button>
          ) : null}
        </div>
      )}
    </>
  );
}

/**
 * Who merges its PRs: the Let fleetd merge switch, off by default (D828), with the line under it saying what its
 * state means; switched here or later in the bot's settings.
 */
function Merges({ merges, actions }: { merges: "people" | "fleetd"; actions: StartActions }) {
  return (
    <div data-merges={merges}>
      <Switch
        label={NEW_BOT_MERGES_SWITCH}
        description={`${NEW_BOT_MERGES[merges]} Switch it later in the bot's settings.`}
        checked={merges === "fleetd"}
        onCheckedChange={(on) => actions.onMerges?.(on ? "fleetd" : "people")}
      />
    </div>
  );
}

/** Where it runs: fleetd's computers (their plans while none is bought), or a computer of the person's own. */
function Run({ run, actions }: { run: RunStep; actions: StartActions }) {
  if (run.at === "fleetd") return <Text size="sm" tone="quiet">{`Runs on fleetd's computers · ${run.what}`}</Text>;
  if (run.at === "machine") return <Text size="sm" tone="quiet">{`Runs on ${run.machine}`}</Text>;
  if (run.at === "own") {
    return (
      <div className={s.run}>
        <Place step={run.computer} actions={actions} />
        {run.fleetd ? (
          <div>
            <Button variant="link" onClick={() => actions.onOwn?.(false)}>
              Use fleetd&apos;s computers instead
            </Button>
          </div>
        ) : null}
      </div>
    );
  }
  const chosen = run.plans.find((p) => p.key === run.picked);
  return (
    <div className={s.run}>
      <Text size="sm" tone="quiet">
        It runs on fleetd&apos;s computers, on a plan:
      </Text>
      {run.message === undefined ? null : (
        <span role="status">
          <Text size="sm" tone="warning">
            {run.message}
          </Text>
        </span>
      )}
      <div className={s.plans} role="radiogroup" aria-label="Plan">
        {run.plans.map((p) => (
          <button
            key={p.key}
            type="button"
            role="radio"
            aria-checked={run.picked === p.key}
            className={cx(s.plan, run.picked === p.key && s.planOn)}
            disabled={!run.canBuy}
            onClick={() => actions.onPlan?.(p.key)}
          >
            <Text strong>{p.name}</Text>
            <Text size="sm" tone="quiet">{`${dollars(p.priceCents)} a month`}</Text>
            {p.agentsAtOnce === undefined ? null : <Text size="sm" tone="quiet">{`${p.agentsAtOnce} agents`}</Text>}
          </button>
        ))}
      </div>
      {chosen === undefined ? null : (
        <Text size="sm" tone="quiet">{`Includes ${dollars(chosen.creditsCents)} of computer time a month. Cancel any time.`}</Text>
      )}
      {run.canBuy ? (
        <Text size="sm" tone="quiet">
          {run.business === true ? "Stripe asks for your VAT number, business name and address. " : null}
          <Button variant="link" onClick={() => actions.onBusiness?.(run.business !== true)}>
            {run.business === true ? "Buying as a person" : "Buying for a business? Add your VAT number"}
          </Button>
        </Text>
      ) : null}
      {run.back === "cancelled" ? (
        <span role="status">
          <Text size="sm" tone="quiet">
            Checkout cancelled: nothing was charged.
          </Text>
        </span>
      ) : null}
      {run.canBuy ? null : (
        <Text size="sm" tone="quiet">
          An owner or admin of the workspace picks a plan.
        </Text>
      )}
    </div>
  );
}

/** A computer of the person's own: its join line, one joined, or why agents can't run there yet. */
function Place({ step, actions }: { step: ComputerStep; actions: StartActions }) {
  const [copied, setCopied] = useState(false);
  if (step.at === "ready" || step.at === "hosted") return <Joined>{`Runs on ${step.at === "ready" ? step.machine : step.provider}`}</Joined>;
  if (step.at === "hosted_wait") return <Waiting>{`Getting ${step.provider} ready`}</Waiting>;
  if (step.at === "hosted_failed")
    return (
      <>
        <Problem>{step.reason}</Problem>
        <Text as="p" tone="quiet">
          {step.fix}
        </Text>
        <div>
          <Button variant="primary" disabled={step.trying === true} onClick={actions.onHostedRetry}>
            {step.trying === true ? "Trying again…" : "Try again"}
          </Button>
        </div>
      </>
    );
  if (step.at === "offline") {
    return (
      <>
        <span role="status">
          <Text tone="warning">{`${step.machine} is offline. Turn it on, or start fleetd on it.`}</Text>
        </span>
        <Waiting>{`Waiting for ${step.machine}`}</Waiting>
      </>
    );
  }
  if (step.at === "unusable") {
    return (
      <>
        <span role="status">
          <Text tone="warning">{`${step.machine} joined, but agents can't run there yet.`}</Text>
        </span>
        <Text as="p" tone="quiet">
          {step.reason}
        </Text>
        <Waiting>{`Waiting for ${step.machine} to be ready`}</Waiting>
      </>
    );
  }
  const { line, here } = step;
  if (here?.at === "opened")
    return (
      <>
        <Waiting>{`Connecting ${here.name}`}</Waiting>
        <Text as="p" tone="quiet">
          The terminal is installing fleetd and joining. This page moves on by itself when it has.
        </Text>
      </>
    );
  return (
    <>
      {here === undefined ? null : (
        <div className={s.here}>
          <div className={s.actions}>
            <Button variant="primary" size="md" disabled={here.at === "opening"} onClick={actions.onConnectHere}>
              {here.at === "opening" ? "Opening a terminal…" : `Connect ${here.name}`}
            </Button>
          </div>
          <Problem>{here.error}</Problem>
        </div>
      )}
      <Text as="p" size="sm" tone="quiet">
        {here === undefined ? "Paste this in a terminal on a Mac or Linux computer of yours. It installs fleetd and joins this workspace; agents run while it's on." : "Or paste this in a terminal on another Mac or Linux computer of yours."}
      </Text>
      {line !== null ? (
        <>
          <div className={s.line}>
            {/* Each word whole on its line: the command breaks only between its words, never inside a flag. */}
            <code className={s.lineText}>
              {line.split(" ").map((word, i) => (
                <span key={i}>
                  {i === 0 ? null : " "}
                  <span className={s.word}>{word}</span>
                </span>
              ))}
            </code>
            <Button
              onClick={() => {
                actions.onCopy?.(line);
                void copyText(line).then(setCopied);
              }}
              onBlur={() => setCopied(false)}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <Waiting>Waiting for it to connect</Waiting>
        </>
      ) : step.error === undefined ? (
        <Waiting>Making the command to paste</Waiting>
      ) : (
        <Problem>{step.error}</Problem>
      )}
    </>
  );
}

// ── A teammate's ─────────────────────────────────────────────────────────────────────────────────────────────────

function Projects({ projects, actions }: { projects: readonly TeamProject[]; actions: StartActions }) {
  return (
    <ul className={s.list}>
      {projects.length === 0 ? (
        <li>
          <button type="button" className={s.row} onClick={actions.onEmpty}>
            <span className={s.empty}>
              <Plus size={14} aria-hidden />
              New bot
            </span>
          </button>
        </li>
      ) : null}
      {projects.map((p) => (
        <li key={p.key}>
          <button type="button" className={cx(s.row, s.projectRow)} onClick={() => actions.onOpen?.(p.key)}>
            <Bot state={p.busy ? "working" : "idle"} size={24} />
            <span className={s.projectName}>{p.name}</span>
            <Text size="xs" tone="quiet">
              {p.line}
            </Text>
          </button>
        </li>
      ))}
    </ul>
  );
}

// ── Parts ────────────────────────────────────────────────────────────────────────────────────────────────────────

function Problem({ children }: { children: string | undefined }) {
  if (children === undefined) return null;
  return (
    <span role="alert">
      <Text size="sm" tone="danger">
        {children}
      </Text>
    </span>
  );
}

function Joined({ children }: { children: string }) {
  return (
    <div className={s.joined}>
      <Check size={14} strokeWidth={2.5} className={s.ok} aria-hidden />
      <Text>{children}</Text>
    </div>
  );
}

/** What the page waits on: the walking ring and its words, quiet. */
function Waiting({ children, glyph = "thinking" }: { children: string; glyph?: "thinking" | "working" }) {
  return (
    <div className={s.waiting} role="status">
      <StateGlyph state={glyph} />
      <Text tone="quiet">{children}</Text>
    </div>
  );
}

/** GitHub's mark, as GitHub gives it, in the button's own colour. */
function GithubMark() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden fill="currentColor">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}
