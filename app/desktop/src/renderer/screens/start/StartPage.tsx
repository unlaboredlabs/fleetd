// Get started (model.ts): one page, the bot and a line of what fleetd is about to do for the person, then two steps,
// one open at a time: a repo, a model (Settings › AI's company rows); under them, once both are done, the button that
// starts the bot. A step done is its title and what it ended on, one still to come its
// title alone. Nothing to read at rest but the open step's own words; a command only where nothing else can do it
// (a computer of the person's own joining; `claude setup-token` only behind Claude's failed Sign in). Skip for now goes to the app; the
// You menu keeps a quiet Finish setting up until no step is left. Opened again with every step done, it says Back to
// the app.
import { settingsPath } from "../../../shared/settingsPages";
import { Check, Plus, Search } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Bot, Button, copyText, cx, Input, StateGlyph, Switch, Text } from "../../ui";
import { NEW_BOT_MERGES_SWITCH, NEW_BOT_MERGES_WHAT } from "../settings/whoMergesModel";
import {
  botOf,
  connectedProvider,
  currentStep,
  modelWhat,
  PROVIDER_NAMES,
  matching,
  dollars,
  runReady,
  stepDone,
  stepsLeft,
  stepsOf,
  type ComputerStep,
  type GithubStep,
  type ModelProvider,
  type ModelStep,
  type RepoStep,
  type RunStep,
  type StartView,
  type StepId,
  type TeamProject,
} from "./model";
import s from "./start.module.css";
import { onWeb } from "../../src/web";
import { CompanyList } from "../settings/Ai";

/** GitHub's trip under way: the web app's tab leaves for it; the desktop app waits on the browser. */
const githubWait = () => (onWeb() ? "Opening GitHub…" : "Waiting for GitHub…");

export interface StartActions {
  readonly onCopy?: (line: string) => void;
  /** The desktop app's Connect this computer: a terminal opens, installs fleetd and joins this workspace. */
  readonly onConnectHere?: () => void;
  /** Hosted sandboxes that didn't get ready: their provider's key tested again, and the wait started over. */
  readonly onHostedRetry?: () => void;
  /** The model step's Continue: the company connected, used; the step ticks with it. */
  readonly onModelUse?: (provider: ModelProvider | undefined) => void;
  /** The model step opened again. */
  readonly onModelChange?: () => void;
  /** On the cloud before paying: a company's plan signed in with after Start's checkout. */
  readonly onModelLater?: (provider: ModelProvider) => void;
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

const TITLES: Record<Exclude<StepId, "start">, string> = { repo: "Pick a repo", model: "Connect a model", github: "Connect GitHub", project: "Open a bot" };
/** A plan's sign-in left for later, on the model step's done line: until when. */
const LATER_WORDS = { checkout: "sign in after checkout", computer: "sign in on your computer" } as const;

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
          {view.who === "owner" && open === "repo" ? (
            <Text as="p" tone="quiet" className={s.lead}>
              Pick a repo for your first bot to work on.
            </Text>
          ) : null}
        </div>
        <ol className={s.steps}>
          {steps.map((step, i) => (
            <Step key={step} n={i + 1} id={step} view={view} open={step === open} actions={actions} />
          ))}
        </ol>
        {view.who === "owner" && open === "start" && !stepDone(view, "start") ? (
          <section className={cx(s.step, s.open, s.last)} aria-label="Start your bot">
            <div className={s.body}>
              <Start view={view} actions={actions} />
            </div>
          </section>
        ) : null}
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

function Step({ n, id, view, open, actions }: { n: number; id: Exclude<StepId, "start">; view: StartView; open: boolean; actions: StartActions }) {
  // A repo skipped is passed, not done: its row says "No repo" without a tick.
  const skipped = id === "repo" && view.who === "owner" && view.repo.at === "picked" && view.repo.repo === null;
  const done = stepDone(view, id);
  const ticked = done && !skipped;
  return (
    <li className={cx(s.step, open && s.open)} data-step={id} aria-current={open ? "step" : undefined}>
      <div className={s.stepHead}>
        <span className={cx(s.mark, ticked && s.markDone, open && s.markOpen)} aria-hidden>
          {ticked ? <Check size={12} strokeWidth={2.5} /> : n}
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
          <Text tone="quiet" className={s.endedWhat}>{view.repo.repo ?? "No repo"}</Text>
          <Button variant="link" onClick={actions.onRepoChange}>
            Change
          </Button>
        </span>
      );
    }
    if (id === "model" && (stepDone(view, id) || view.model.later !== undefined)) {
      return (
        <span className={s.ended}>
          <Text tone="quiet" className={s.endedWhat}>{view.model.later === undefined ? modelWhat(view.model) : `${PROVIDER_NAMES[view.model.picked]} · ${LATER_WORDS[view.model.later]}`}</Text>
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

function body(id: Exclude<StepId, "start">, view: StartView, actions: StartActions): ReactNode {
  if (view.who === "teammate") return id === "github" ? <Github step={view.github} actions={actions} /> : <Projects projects={view.projects} actions={actions} />;
  if (id === "repo") return <Repo step={view.repo} actions={actions} />;
  return <Model step={view.model} actions={actions} />;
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
          <Text tone="quiet">Signed in to GitHub. No repositories connected.</Text>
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
          {`GitHub isn't connected, so only this machine's repos are listed. It's needed before the first PR: ${settingsPath(false, "Connections")}.`}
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
  const signedIn = step.at === "todo" && step.signedIn === true;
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
        {signedIn ? "Signed in to GitHub. No repositories connected." : "Choose on GitHub which repositories fleetd may work on. You come straight back here."}
      </Text>
      {step.at === "todo" && step.error !== undefined ? (
        <span role="alert">
          <Text size="sm" tone="danger">
            {step.error}
          </Text>
        </span>
      ) : null}
      <div className={s.actions}>
        <Button variant="primary" size="md" icon={<GithubMark />} disabled={going} onClick={signedIn ? actions.onGithubRepos : actions.onGithub}>
          {going ? githubWait() : signedIn ? "Choose repositories" : "Connect GitHub"}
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

/**
 * What the agents think with: Settings › AI's own company rows (Claude, Google Antigravity, OpenAI), each with
 * Connect: sign in with your plan, or add the workspace's key. Once one, or an added endpoint, reaches the agents, Continue goes on with it.
 * On the cloud before paying, a plan's sign-in has nowhere to run yet: picking it goes on to Start, and it comes after
 * the checkout.
 */
function Model({ step, actions }: { step: ModelStep; actions: StartActions }) {
  const connected = connectedProvider(step);
  return (
    <>
      <CompanyList planLater={step.laterOk === true ? actions.onModelLater : undefined} />
      {connected === undefined && step.endpoint === undefined ? null : (
        <div className={s.actions}>
          <Button variant="primary" size="md" onClick={() => actions.onModelUse?.(connected)}>
            Continue
          </Button>
        </div>
      )}
    </>
  );
}

// ── Start ─────────────────────────────────────────────────────────────────────────────────────────────────────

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
      {repo === null ? null : (
        <>
          <Text as="p">{`Your bot reads ${repo} and says hello in chat.`}</Text>
          <Merges merges={view.merges} actions={actions} />
        </>
      )}
      <Run run={run} actions={actions} />
      <Problem>{start.at === "todo" ? start.error : undefined}</Problem>
      {adding ? (
        <Waiting glyph="working">
          <Starting what={start.what} />
        </Waiting>
      ) : confirming ? (
        <Waiting>Confirming your payment with Stripe</Waiting>
      ) : blocked ? null : (
        <div className={s.actions}>
          <Button variant="primary" size="md" disabled={checkout} onClick={actions.onStart}>
            {checkout ? "Opening checkout…" : buying ? "Subscribe and start" : start.at === "todo" && start.error !== undefined ? "Try again" : repo === null ? "Start chatting" : "Start"}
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
 * Who merges its PRs: the Let fleetd merge switch, off by default (D828), with the line under it saying what it does;
 * switched here or later in the bot's settings.
 */
function Merges({ merges, actions }: { merges: "people" | "fleetd"; actions: StartActions }) {
  return (
    <div data-merges={merges}>
      <Switch
        label={NEW_BOT_MERGES_SWITCH}
        description={NEW_BOT_MERGES_WHAT}
        checked={merges === "fleetd"}
        onCheckedChange={(on) => actions.onMerges?.(on ? "fleetd" : "people")}
      />
    </div>
  );
}

/** Where it runs: fleetd's computers (their plans while none is bought), or a computer of the person's own. */
function Run({ run, actions }: { run: RunStep; actions: StartActions }) {
  if (run.at === "fleetd") return <Text size="sm" tone="quiet">{`Runs on fleetd's computers · ${run.what}`}</Text>;
  if (run.at === "machine") return <Text size="sm" tone="quiet">Runs on your machines</Text>;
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
            {/* Each word whole: the command breaks only between its words, never inside one (the code ends in … instead). */}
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
/** "Starting storefront", and how long it's been once that's more than a moment, so a slow start reads as working. */
function Starting({ what }: { what: string }) {
  const [since] = useState(() => Date.now());
  const [now, setNow] = useState(since);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.floor((now - since) / 1000);
  return <>{seconds < 5 ? `Starting ${what}` : `Starting ${what} · ${seconds} s`}</>;
}

function Waiting({ children, glyph = "thinking" }: { children: ReactNode; glyph?: "thinking" | "working" }) {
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
