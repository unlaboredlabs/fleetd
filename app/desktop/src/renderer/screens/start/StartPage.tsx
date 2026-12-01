// Get started (model.ts): one page, the bot and a line of what fleetd is about to do for the person, then three steps,
// one open at a time: a repo, Claude, Start. A step done is its title and what it ended on, one still to come its
// title alone. Nothing to read at rest but the open step's own words; a command only where nothing else can do it
// (`claude setup-token` for a subscription, a computer of the person's own joining). Skip for now goes to the app; the
// You menu keeps a quiet Finish setting up until no step is left.
import { settingsPath } from "../../../shared/settingsPages";
import { Check, Plus, Search } from "lucide-react";
import { useState, type ReactNode } from "react";
import { ANTHROPIC_ENDPOINT, endpointToSave } from "../../../shared/claudeEndpoint";
import { Bot, Button, copyText, cx, Field, Input, InlineCode, SecretInput, Segmented, StateGlyph, Text } from "../../ui";
import { KEY_PLACEHOLDER, SETUP_TOKEN, TOKEN_PLACEHOLDER } from "../settings/claudeModel";
import {
  botOf,
  currentStep,
  matching,
  dollars,
  repoWords,
  runReady,
  stepDone,
  stepsOf,
  type ClaudeStep,
  type ComputerStep,
  type GithubStep,
  type KeyState,
  type RepoStep,
  type RunStep,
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

const TITLES: Record<StepId, string> = { repo: "Pick a repo", claude: "Connect Claude", start: "Start", github: "Connect GitHub", project: "Open a bot" };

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
            Skip for now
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
    if (id === "claude" && view.claude.at === "done") return <Text tone="quiet">{view.claude.what}</Text>;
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
  if (id === "claude") return <Claude step={view.claude} actions={actions} />;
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
          No repositories on this machine yet, and gh lists none. Clone one into ~/src, or start without one.
        </Text>
      ) : step.none === true ? (
        <div className={s.none}>
          <Text tone="quiet">fleetd&apos;s GitHub App reaches no repositories yet.</Text>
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
          {`GitHub isn't connected, so only this machine's repos are listed. It's needed before the first PR: ${settingsPath(false, "Setup", "GitHub")}.`}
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

// ── 2. Claude ────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Claude: the person's subscription (the token `claude setup-token` prints) or the workspace's API key, pasted here;
 * a computer whose claude is logged out logs in from here instead. Claude only ever runs inside Claude Code.
 */
function Claude({ step, actions }: { step: ClaudeStep; actions: StartActions }) {
  // A key saved and not working yet opens on it, with its Test's words.
  const [way, setWay] = useState<"key" | "own">(step.at === "account" && step.key !== undefined && step.token === undefined ? "key" : "own");
  if (step.at === "wait") return <Waiting>Waiting for the workspace&apos;s computer</Waiting>;
  if (step.at === "done") return null;
  if (step.at === "key") return <ClaudeKey state={step.key} actions={actions} />;
  const own = { value: "own" as const, label: step.at === "login" ? "Claude login" : "Subscription" };
  const key = { value: "key" as const, label: "API key" };
  return (
    <>
      <Segmented label="How agents reach Claude" options={[own, key]} value={way} onChange={setWay} />
      {way === "key" ? <ClaudeKey state={step.key} actions={actions} /> : step.at === "login" ? <Login step={step} actions={actions} /> : <Token state={step.token} actions={actions} />}
    </>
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

/** A computer's own Claude login: Log in, its page, then the code it shows. */
function Login({ step, actions }: { step: Extract<ClaudeStep, { at: "login" }>; actions: StartActions }) {
  const [code, setCode] = useState("");
  return step.login === "start" || step.login === "starting" ? (
    <>
      <Text as="p" tone="quiet">
        {`Log in to Claude on ${step.machine}, so its agents can work.`}
      </Text>
      <Problem>{step.error}</Problem>
      <div className={s.actions}>
        <Button variant="primary" size="md" disabled={step.login === "starting"} onClick={actions.onClaudeLogin}>
          {step.login === "starting" ? "Opening Claude…" : "Log in to Claude"}
        </Button>
      </div>
    </>
  ) : (
    <>
      <Text as="p" tone="quiet">
        {step.opened === false ? "The browser didn't open Claude's sign-in page. Open it, sign in, then paste the code it shows." : "Sign in on the page that opened, then paste the code it shows."}
      </Text>
      <form
        className={s.codeRow}
        onSubmit={(e) => {
          e.preventDefault();
          actions.onClaudeCode?.(code);
        }}
      >
        <Input mono aria-label="Code from Claude" placeholder="Code" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" />
        <Button type="submit" variant="primary" size="md" disabled={step.login === "checking"}>
          {step.login === "checking" ? "Logging in…" : "Log in"}
        </Button>
      </form>
      <div>
        <Button variant="link" className={s.again} onClick={actions.onClaudeLogin}>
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
      <Text as="p">{repo === null ? "Its lead starts in a folder of its own and asks what you'd like to build." : `Its lead reads ${repoWords(repo)} and tells you what it would do first.`}</Text>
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

/** Who merges its PRs: the person by default (D828), flipped here or later in the bot's settings. */
function Merges({ merges, actions }: { merges: "people" | "fleetd"; actions: StartActions }) {
  return (
    <Text as="p" size="sm" tone="quiet">
      {merges === "people" ? "You merge its PRs on GitHub. " : "fleetd merges its PRs once reviewed and green. "}
      <Button variant="link" onClick={() => actions.onMerges?.(merges === "people" ? "fleetd" : "people")}>
        {merges === "people" ? "Let fleetd merge" : "Merge them yourself"}
      </Button>
      {", or switch later in the bot's settings."}
    </Text>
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
        <Waiting>Making a line</Waiting>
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
