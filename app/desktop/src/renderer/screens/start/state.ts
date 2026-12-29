// Get started's view from the workspace's own state (model.ts says what each step waits on): the person's GitHub and
// the App's installations (github_app_get), the repositories the App reaches (the cloud's GITHUB_REPOS_PATH), Claude
// (claude_accounts_get), the workspace's billing (GET /billing/v1) and machines, its bots, New bot's flow while it makes
// one. What only this browser knows (the repo picked, a computer of their own asked for, the plan picked, a Start that
// went to Stripe's checkout, Skip for now) is kept in its storage per workspace (kept.ts).
//
// Both paths are here, the same two steps. A self-hosted workspace's (`self`) runs on its own machine, Claude is that
// machine's login (or the workspace's API key), and its repos are the machine's checkouts and what gh lists there
// (project_discover); a cloud team's are fleetd's App's, on fleetd's computers or one of its own.
import { pathOf } from "../../../shared/gitHost.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import type { MachineJoinOutput } from "../../../shared/contracts";
import type { CloudRepo } from "../../../shared/cloud";
import { freeRunWord, topLine } from "../../../shared/billing";
import { CallError } from "../../src/data/queries";
import { useData, useHub, useToolQuery } from "../../src/data/react";
import { selectShownProjects } from "../../src/data/selectors";
import { onWeb } from "../../src/web";
import { useHubRole } from "../admin/role";
import { useBilling } from "../admin/billingQuery";
import { openAddProject, startBot, type AddUi } from "../projects/store";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { runnableEndpoint } from "../../../shared/connections";
import { machineLabel } from "../../../shared/providers";
import { navigate } from "../shell/navigation";
import { toHash } from "../shell/routes";
import {
  claudeLoggedOut,
  claudeMachine,
  claudeStepOf,
  defaultProvider,
  runsOnOf,
  dollars,
  companyStepOf,
  modelDone,
  modelReady,
  lineWithIdentity,
  projectLine,
  pushedWords,
  runReady,
  stepsLeft,
  type ComputerStep,
  type GithubStep,
  type HereChoice,
  type KeyTest,
  type ModelProvider,
  type ModelStep,
  type PlanChoice,
  type RepoStep,
  type RunStep,
  type StartStep,
  type StartView,
} from "./model";
import { hasStart, skipHere, startScreen, takeBillingBack, takeGithubReturn, useKept, writeKept } from "./kept";
import type { StartActions } from "./StartPage";

/** What Get started calls fleetd's own computers, where a cloud team's agents run once they are bought. */
const COMPUTERS = "fleetd's computers";
/** A bot made without a repo is named this: the person renames it whenever they like. */
const NO_REPO_NAME = "first-bot";
/** How often Stripe's word is looked for once its checkout came back paid. */
const PAID_POLL_MS = 2_500;
/** Where Stripe's checkout comes back to: this page, which then starts the bot. */
const BACK_HERE = "/#/start";

const noInput = {};
const GOOGLE = { provider: "google" } as const;
const OPENAI = { provider: "openai" } as const;
const XAI = { provider: "xai" } as const;

/** A query answered, or failed. */
const told = (q: { readonly data?: unknown; readonly error: unknown }) => q.data !== undefined || q.error !== null;

/** A workspace key's last Test as the model step reads it, or why its Test couldn't run (`threw`, for that key alone). */
const keyTest = (
  key: { readonly updatedAt: string; readonly lastTest?: { readonly ok: boolean; readonly error?: string | undefined } | undefined } | undefined,
  threw: { readonly of: string; readonly error: string } | null,
  refused: string,
): KeyTest =>
  key === undefined
    ? false
    : key.lastTest?.ok === true
      ? "works"
      : key.lastTest !== undefined
        ? { failed: key.lastTest.error ?? refused }
        : threw?.of === key.updatedAt
          ? { failed: threw.error }
          : "testing";

/**
 * The page's view and what its controls do, or null until the workspace has said enough to tell. `page`: the page
 * itself is on show, which makes a join line, reads the repositories and starts a bot coming back from Stripe; the You
 * menu's row asks without them. `add`: New bot's state (projects/store), while the page waits on the bot it started.
 */
export function useStart(
  page: boolean,
  add?: AddUi,
): {
  readonly view: StartView | null;
  readonly actions: StartActions;
  readonly later: boolean;
} {
  const hub = useHub();
  const role = useHubRole();
  const call = useHubCall();
  const refetch = useRefetch();
  const live = useData((d) => d.fresh);
  const machines = useData((d) => d.machines);
  const projects = useData((d) => d.projects);
  const rows = useData(selectShownProjects);
  const kept = useKept(hub.id);
  const cloudTeam = hasStart(hub);
  // A self-hosted workspace: nothing of fleetd's cloud is asked (no App, no billing), the rest is the same.
  const self = hub.cloud !== true;
  const github = useToolQuery("github_app_get", noInput, { enabled: cloudTeam });
  const [now] = useState(() => Date.now());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const bots = useMemo(() => {
    const work = new Map((rows ?? []).map((r) => [r.key, r]));
    return Object.entries(projects)
      .filter(([, p]) => p.archivedAt === undefined)
      .map(([key, project]) => ({ key, project, running: work.get(key)?.running ?? 0, working: work.get(key)?.working ?? false }))
      .sort((a, b) => a.project.title.localeCompare(b.project.title) || a.key.localeCompare(b.key));
  }, [projects, rows]);
  // An owner or admin of the workspace, who has its steps to take; once a bot is made they see its bots as a teammate does.
  const admin = (cloudTeam || self) && hub.invited !== true && role.administers && !role.pending;
  // The workspace's computers of its own: neither the agents' Mac nor the runner of fleetd's computers.
  const listed = Object.values(machines).filter((m) => m.agentsMac !== true && m.runner !== true);
  const runnerMachine = Object.values(machines).find((m) => m.runner === true);

  // GitHub's trip and Stripe's checkout come back to this page with what they ended on.
  const [back] = useState(() => (page ? takeGithubReturn() : null));
  useEffect(() => {
    if (back === null) return;
    if (back.at === "requested") writeKept(hub.id, { github: "requested" });
    else if (back.at !== "failed") writeKept(hub.id, { github: null });
    refetch(["github_app_get"]);
  }, [back, hub.id, refetch]);
  const [paidBack] = useState(() => (page ? takeBillingBack() : null));
  useEffect(() => {
    // Cancelled on Stripe's page: nothing was charged, and Start is pressed again from here.
    if (paidBack === "cancelled") writeKept(hub.id, { starting: null });
  }, [paidBack, hub.id]);

  // ── Where it runs ──────────────────────────────────────────────────────────────────────────────────────────────
  const billing = useBilling(cloudTeam && admin && live);
  const provided = billing.data?.providedOn === true ? billing.data : undefined;
  const held = provided === undefined ? null : topLine(provided);
  const settled = !billing.isLoading;
  // A computer of their own: asked for, or fleetd's computers not on for this workspace, or one joined already.
  const own = self || listed.length > 0 || kept.own === true || (settled && provided === undefined);
  const wantLine = !self && page && admin && live && settled && own && listed.length === 0;
  const [join, setJoin] = useState<{ readonly out: MachineJoinOutput | null; readonly error?: string }>({ out: null });
  useEffect(() => {
    if (!wantLine) return undefined;
    let timer: number | undefined;
    let stopped = false;
    const make = () => {
      call("machine_join", {}).then(
        (out) => {
          if (stopped || !mounted.current) return;
          setJoin({ out });
          // The next line a few seconds before this one's code runs out, so the one on show always works.
          const wait = Math.max(5_000, Date.parse(out.expiresAt) - Date.now() - 5_000);
          timer = window.setTimeout(make, wait);
        },
        (e: unknown) => !stopped && mounted.current && setJoin({ out: null, error: errorText(e) }),
      );
    };
    make();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [wantLine, call]);

  // The desktop app's Connect this computer: main opens a terminal that installs fleetd and joins with a line of its own.
  const [here, setHere] = useState<HereChoice["at"] | { readonly error: string }>("todo");
  const hereName = (window.fleetd as Partial<Window["fleetd"]> | undefined)?.platform === "darwin" ? "this Mac" : "this computer";
  const hereChoice: HereChoice | undefined = onWeb() ? undefined : typeof here === "string" ? { at: here, name: hereName } : { at: "todo", name: hereName, error: here.error };

  const loggedOut = listed.find((m) => claudeLoggedOut(m));
  const unusable = listed.find((m) => m.status === "degraded" && !claudeLoggedOut(m));
  const ready = listed.find((m) => m.status === "online" && !claudeLoggedOut(m)) ?? null;
  const offline = listed.find((m) => m.status === "offline");
  const joined = ready ?? loggedOut ?? null;
  const computer: ComputerStep =
    ready !== null
      ? { at: "ready", machine: ready.name }
      : loggedOut !== undefined
        ? { at: "ready", machine: loggedOut.name }
        : unusable !== undefined
          ? { at: "unusable", machine: unusable.name, reason: unusable.degradedReason ?? `Agents can't run on ${unusable.name} yet.` }
          : offline !== undefined
            ? { at: "offline", machine: offline.name }
            : {
                at: "line",
                line: join.out === null ? null : lineWithIdentity(join.out.line, github.data?.me?.lapsed === true ? undefined : github.data?.me, role.me?.name),
                ...(join.error === undefined ? {} : { error: join.error }),
                ...(hereChoice === undefined ? {} : { here: hereChoice }),
              };

  // fleetd's computers: their plans while none is bought, Solo first.
  const plans: readonly PlanChoice[] = (provided?.plans ?? []).map((p) => ({
    key: p.key,
    name: p.name,
    priceCents: p.priceCents,
    creditsCents: p.creditsCents,
    ...(p.agentsAtOnce === undefined ? {} : { agentsAtOnce: p.agentsAtOnce }),
  }));
  const picked = plans.some((p) => p.key === kept.plan) ? (kept.plan as string) : (plans[0]?.key ?? "");
  const [business, setBusiness] = useState(false);
  // Self-hosted: the workspace's own machine, which fleetd init joined (a machine that joined later counts too).
  const selfMachine = ready ?? joined ?? listed[0] ?? null;
  const run: RunStep = self
    ? { at: "machine", machine: selfMachine?.name ?? "this machine" }
    : own
    ? { at: "own", computer, fleetd: provided !== undefined && listed.length === 0 }
    : held === null && provided !== undefined
      ? { at: "fleetd", what: provided.plan !== null ? `${provided.plan.name} plan` : provided.free != null ? freeRunWord(provided.free, provided.currency) : `${dollars(Math.max(0, provided.credits.leftCents))} of credits` }
      : {
          at: "buy",
          plans,
          picked,
          canBuy: provided?.canBuy ?? false,
          // A new workspace's are just not bought yet: no warning for that, only for ones that stopped.
          ...(provided === undefined || held === null || provided.held === "none" ? {} : { message: held.message }),
          ...(paidBack === null ? {} : { back: paidBack }),
          ...(business ? { business: true as const } : {}),
        };
  // Back from Stripe paid: its word reaches the workspace by its webhook, a few seconds later. Looked for until then.
  const confirming = run.at === "buy" && run.back === "paid";
  useEffect(() => {
    if (!confirming) return undefined;
    const timer = window.setInterval(() => void billing.refetch(), PAID_POLL_MS);
    return () => window.clearInterval(timer);
  }, [confirming, billing]);

  // ── Model: Settings › AI's company rows ───────────────────────────────────────────────────────────────────────
  // On the cloud, a plan's sign-in runs on fleetd's computers, which need a plan or credits first: before that it comes
  // after Start's checkout (laterOk), so nobody needs a terminal.
  const laterOk = !self && !own && run.at === "buy";

  // The steps left alone (the workspace menu asks them of every workspace each time it opens) ask first only the
  // provider the page would pick: the one picked here, else the one the default profile runs on. Connected, the step is
  // done whatever the others say, so they are asked only when it isn't.
  const profilesNow = useToolQuery("profiles_list", noInput, { enabled: admin && live });
  const runsOn = runsOnOf(profilesNow.data?.profiles);
  const [every, setEvery] = useState(page || kept.modelAll === true);
  const first = kept.model ?? (told(profilesNow) ? (runsOn ?? "claude") : undefined);
  const asks = (p: ModelProvider) => admin && live && (every || first === p);

  // Claude: the workspace's key with its last Test, a computer's own login, or a person's plan the leads run on.
  const accounts = useToolQuery("claude_accounts_get", noInput, { enabled: asks("claude") });
  // The key's Test, run here once for each key saved without one: the hub keeps how it went as the key's last Test.
  const hubApi = accounts.data?.hubApi;
  const [testThrew, setTestThrew] = useState<{ readonly of: string; readonly error: string } | null>(null);
  const untested = page && admin && hubApi !== undefined && hubApi.lastTest === undefined ? hubApi.updatedAt : null;
  useEffect(() => {
    if (untested === null) return;
    call("claude_account_test", { account: "hub_api" }, { timeoutMs: 120_000 }).then(
      () => mounted.current && refetch(["claude_accounts_get"]),
      (e: unknown) => mounted.current && setTestThrew({ of: untested, error: errorText(e) }),
    );
  }, [untested, call, refetch]);
  const leadsRunOn = accounts.data?.leadsRunOn;
  const claude = claudeStepOf({
    hubKey: keyTest(hubApi, testThrew, "Claude refused this key."),
    leadsPlan:
      leadsRunOn?.kind === "account" && leadsRunOn.account.kind === "person"
        ? leadsRunOn.account.personId === accounts.data?.me?.person.personId
          ? "Your plan"
          : "The owner's plan"
        : null,
    ready: claudeMachine(listed)?.name ?? null,
  });

  // Google Antigravity: the workspace's Gemini key with its last Test, a machine's Google sign-in, or the person's plan.
  const google = useToolQuery("antigravity_status", noInput, { enabled: asks("google") });
  const googlePlans = useToolQuery("model_accounts_get", GOOGLE, { enabled: asks("google") });
  const googlePlan = googlePlans.data?.me?.subscription;
  const teamKey = google.data?.teamKey;
  const [geminiThrew, setGeminiThrew] = useState<{ readonly of: string; readonly error: string } | null>(null);
  const geminiUntested = page && admin && teamKey !== undefined && teamKey.lastTest === undefined ? teamKey.updatedAt : null;
  useEffect(() => {
    if (geminiUntested === null) return;
    call("gemini_key_test", {}, { timeoutMs: 60_000 }).then(
      () => mounted.current && refetch(["antigravity_status"]),
      (e: unknown) => mounted.current && setGeminiThrew({ of: geminiUntested, error: errorText(e) }),
    );
  }, [geminiUntested, call, refetch]);
  /** A computer's name as the page says it: fleetd's computers for the cloud's own. */
  const nameOf = (machineId: string): string => machineLabel(machines, machineId);
  const signedOn = google.data?.machines.find((m) => m.signedIn !== undefined)?.machineId;
  const googleStep = companyStepOf({
    signedIn: googlePlan !== undefined ? "Your plan" : signedOn === undefined ? null : `Signed in on ${nameOf(signedOn)}`,
    teamKey: keyTest(teamKey, geminiThrew, "Google refused this key."),
  });

  // OpenAI (Codex): the workspace's OpenAI key with its last Test, and the person's own ChatGPT plan.
  const openaiKeys = useToolQuery("openai_status", noInput, { enabled: asks("openai") });
  const openaiPlans = useToolQuery("model_accounts_get", OPENAI, { enabled: asks("openai") });
  const openaiPlan = openaiPlans.data?.me?.subscription;
  const [openaiThrew, setOpenaiThrew] = useState<{ readonly of: string; readonly error: string } | null>(null);
  const openaiKey = openaiKeys.data?.teamKey;
  const openaiUntested = page && admin && openaiKey !== undefined && openaiKey.lastTest === undefined ? openaiKey.updatedAt : null;
  useEffect(() => {
    if (openaiUntested === null) return;
    call("openai_key_test", {}, { timeoutMs: 120_000 }).then(
      () => mounted.current && refetch(["openai_status"]),
      (e: unknown) => mounted.current && setOpenaiThrew({ of: openaiUntested, error: errorText(e) }),
    );
  }, [openaiUntested, call, refetch]);
  const openaiStep = companyStepOf({
    signedIn: openaiPlan === undefined ? null : openaiPlan.plan === undefined ? "Your plan" : `Your ${openaiPlan.plan}`,
    teamKey: keyTest(openaiKey, openaiThrew, "OpenAI refused this key."),
  });

  const xaiKeys = useToolQuery("xai_status", noInput, { enabled: asks("xai") });
  const grokPlans = useToolQuery("model_accounts_get", XAI, { enabled: asks("xai") });
  const grokPlan = grokPlans.data?.me?.subscription;
  const [xaiThrew, setXaiThrew] = useState<{ readonly of: string; readonly error: string } | null>(null);
  const xaiKey = xaiKeys.data?.teamKey;
  const xaiUntested = page && admin && xaiKey !== undefined && xaiKey.lastTest === undefined ? xaiKey.updatedAt : null;
  useEffect(() => {
    if (xaiUntested === null) return;
    call("xai_key_test", {}, { timeoutMs: 120_000 }).then(
      () => mounted.current && refetch(["xai_status"]),
      (e: unknown) => mounted.current && setXaiThrew({ of: xaiUntested, error: errorText(e) }),
    );
  }, [xaiUntested, call, refetch]);
  const xaiStep = companyStepOf({
    signedIn: grokPlan === undefined ? null : "Your Grok subscription",
    teamKey: keyTest(xaiKey, xaiThrew, "xAI refused this key."),
  });

  // Which one: picked here, else the one already connected, else the one the workspace's default runs on.
  const provider =
    kept.model ?? defaultProvider({ claude: claude.at === "done", google: googleStep.at === "done", openai: openaiStep.at === "done", xai: xaiStep.at === "done" }, runsOn);
  // An added endpoint with a model the pickers offer needs none of them.
  const catalog = useToolQuery("ai_chip_catalog", noInput, { enabled: admin && live && every });
  const endpoint = runnableEndpoint(catalog.data);
  const steps = { claude, google: googleStep, openai: openaiStep, xai: xaiStep, ...(endpoint === undefined ? {} : { endpoint }) };
  const model: ModelStep = {
    picked: provider,
    ...steps,
    ...(kept.modelOpen === true ? { open: true as const } : {}),
    ...(laterOk ? { laterOk: true as const } : {}),
    // Left until the checkout; or, the person's own computer picked since, until it links (the sign-in runs there).
    ...(kept.modelLater === true && !modelReady({ picked: provider, ...steps })
      ? laterOk
        ? { later: "checkout" as const }
        : !self && own && listed.length === 0
          ? { later: "computer" as const }
          : {}
      : {}),
  };
  const firstDone = first !== undefined && steps[first].at === "done";
  const firstTold =
    first === "claude" ? told(accounts) : first === "google" ? told(google) && told(googlePlans) : first === "openai" ? told(openaiKeys) && told(openaiPlans) : first === "xai" ? told(xaiKeys) && told(grokPlans) : false;
  const firstFails = firstTold && !firstDone;
  if (firstFails && !every) setEvery(true);
  useEffect(() => {
    // Kept for the next time, which then asks them all together rather than one after the other.
    if (firstDone ? kept.modelAll === true : firstFails && kept.modelAll !== true) writeKept(hub.id, { modelAll: firstDone ? null : true });
  }, [firstFails, firstDone, kept.modelAll, hub.id]);
  const modelTold = firstDone || (every && told(accounts) && told(google) && told(openaiKeys) && told(xaiKeys) && told(catalog));

  // ── Repo ───────────────────────────────────────────────────────────────────────────────────────────────────────
  const [githubBusy, setGithubBusy] = useState<string | null | true>(null);
  const me = github.data?.me;
  const connected = me !== undefined && me.lapsed !== true;
  const installed = (github.data?.app?.installations?.length ?? 0) > 0;
  const githubError = typeof githubBusy === "string" ? githubBusy : back?.at === "failed" ? back.why : undefined;
  const githubStep: GithubStep =
    githubBusy === true
      ? { at: "waiting" }
      : connected && (!admin || installed)
        ? { at: "done", login: me.login }
        : kept.github === "requested"
          ? { at: "requested" }
          : { at: "todo", ...(connected ? { signedIn: true } : {}), ...(githubError === undefined ? {} : { error: githubError }) };
  const wantRepos = page && admin && githubStep.at === "done" && kept.repo === undefined;
  const [repos, setRepos] = useState<{ readonly list: readonly CloudRepo[] | null; readonly problem?: string; readonly none?: true; readonly truncated?: true }>({ list: null });
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (!wantRepos) return;
    void window.fleetd.cloud.githubRepos(hub.id).then((out) => {
      if (!mounted.current) return;
      if (out.ok) setRepos({ list: out.repos, ...(out.truncated ? { truncated: true as const } : {}) });
      else setRepos(out.none === true ? { list: [], none: true } : { list: [], problem: out.failure.message });
    });
  }, [wantRepos, hub.id]);
  // Self-hosted: the machines' checkouts first, then what gh lists on the workspace's machine.
  const discover = useToolQuery("project_discover", noInput, { enabled: self && page && admin && live && kept.repo === undefined });
  const local = useMemo(() => {
    const paths = new Map<string, string>();
    const list: { owner: string; name: string; pushed: string }[] = [];
    for (const m of discover.data?.machines ?? []) {
      for (const r of m.repos) {
        if (r.projectId !== undefined) continue;
        const [owner, name] = r.repo !== undefined ? pathOf(r.repo).split("/") : [r.path.split("/").slice(-2, -1)[0] ?? "", r.name];
        const key = `${owner ?? ""}/${name ?? r.name}`;
        if (paths.has(key)) continue;
        paths.set(key, r.path);
        list.push({ owner: owner ?? "", name: name ?? r.name, pushed: "On this machine" });
      }
    }
    for (const g of discover.data?.github.repos ?? []) {
      if (paths.has(g.repo) || list.some((r) => `${r.owner}/${r.name}` === g.repo)) continue;
      const [owner = "", name = g.repo] = pathOf(g.repo).split("/");
      list.push({ owner, name, pushed: g.pushedAt === undefined ? "" : pushedWords(g.pushedAt, now) });
    }
    return { paths, list };
  }, [discover.data, now]);
  // A bot made already (by `fleetd init`, or another device) picked its repo: the page goes on to the model.
  const madeRepo = bots[0] === undefined ? undefined : (bots[0].project.repos?.[0]?.name ?? null);
  const selfRepo: RepoStep =
    kept.repo !== undefined
      ? { at: "picked", repo: kept.repo === "" ? null : kept.repo }
      : madeRepo !== undefined
        ? { at: "picked", repo: madeRepo }
      : {
          at: "pick",
          repos: local.list,
          query,
          local: true,
          ...(discover.data !== undefined && discover.data.github.ghOn === undefined ? { noGithub: true as const } : {}),
          ...(discover.data === undefined && discover.error === null ? { loading: true } : {}),
          ...(discover.error === null ? {} : { problem: errorText(discover.error) }),
          ...(discover.data !== undefined && local.list.length === 0 ? { none: true as const } : {}),
        };
  const repo: RepoStep = self
    ? selfRepo
    : kept.repo !== undefined
      ? { at: "picked", repo: kept.repo === "" ? null : kept.repo }
      : githubStep.at !== "done"
        ? { at: "github", github: githubStep }
        : {
            at: "pick",
            repos: (repos.list ?? []).map((r) => ({ owner: r.owner, name: r.name, pushed: r.pushedAt === undefined ? "" : pushedWords(r.pushedAt, now) })),
            query,
            ...(wantRepos && repos.list === null ? { loading: true } : {}),
            ...(repos.problem === undefined ? {} : { problem: repos.problem }),
            ...(repos.truncated === true ? { truncated: true as const } : {}),
            ...(repos.none === true || (repos.list !== null && repos.list.length === 0 && repos.problem === undefined) ? { none: true as const } : {}),
          };

  // ── Start ──────────────────────────────────────────────────────────────────────────────────────────────────────
  const [merges, setMerges] = useState<"people" | "fleetd">("people");
  const [startError, setStartError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  // Start pressed here: what New bot's flow says after (its failure, or why it wouldn't go) is this page's to show.
  const [pressed, setPressed] = useState(false);
  const creating = add?.add.phase.kind === "creating" ? add.add.phase : null;
  const failed = pressed && add !== undefined ? addFailure(add) : null;
  const start: StartStep =
    bots[0] !== undefined
      ? { at: "made", name: bots[0].project.title }
      : creating !== null
        ? { at: "adding", what: creating.title }
        : opening
          ? { at: "checkout" }
          : { at: "todo", ...((startError ?? failed) === null ? {} : { error: startError ?? failed ?? "" }) };

  /**
   * The bot made, on the computer it runs on (fleetd's runner, or the person's own). Its lead follows the workspace's
   * Leads pick (Auto: the strongest model of a company connected), as Settings › AI says: Start pins nothing.
   */
  const makeBot = () => {
    const on = self ? selfMachine?.machineId : run.at === "own" ? joined?.machineId : runnerMachine?.machineId;
    if (on === undefined) {
      setStartError(`${COMPUTERS} aren't ready for this workspace yet. Try again in a minute.`);
      return;
    }
    const picked = repo.at === "picked" ? repo.repo : null;
    writeKept(hub.id, { starting: null });
    setPressed(true);
    // A checkout already on the machine is added where it is; anything else is cloned.
    const path = picked === null ? undefined : local.paths.get(picked);
    // `on` only says a computer is there: New bot's flow names it to the hub for a folder alone, and the hub places the rest.
    startBot(
      on,
      picked === null ? null : path !== undefined ? { kind: "folder", path, machineId: on } : { kind: "clone", repo: picked },
      {
        ...(picked === null ? {} : { intro: true as const }),
        ...(picked !== null && merges === "fleetd" ? { merges: "fleetd" as const } : {}),
        ...(picked === null ? { name: NO_REPO_NAME } : {}),
      },
    );
  };

  // Back from Stripe with the bot's Start pressed: once fleetd's computers are bought, it starts by itself.
  const autoStart = page && kept.starting === true && run.at === "fleetd" && repo.at === "picked" && modelDone(model) && start.at === "todo";
  const started = useRef(false);
  useEffect(() => {
    if (!autoStart || started.current) return;
    started.current = true;
    makeBot();
  });

  // ── The view ───────────────────────────────────────────────────────────────────────────────────────────────────
  // A teammate, or an owner whose workspace has a bot already and runs it: the workspace's bots.
  const teammate = !admin || (bots.length > 0 && runReady(run) && modelReady(model));
  const tells = self
    ? live && !role.pending && (!admin || modelTold)
    : cloudTeam && live && !role.pending && told(github) && (!admin || (settled && modelTold));
  // Once told it stays while the person's role is known: a link that drops, or a read asked again, never takes the page
  // (and its Skip for now) away.
  const [toldOnce, setToldOnce] = useState(tells);
  if (tells && !toldOnce) setToldOnce(true);
  const known = (tells || toldOnce) && !role.pending && !role.offline;
  const view: StartView | null = !known
    ? null
    : teammate
      ? {
          who: "teammate",
          team: hub.label,
          github: bots.some(({ project }) => project.repos?.some((repo) => repo.repoKey !== undefined)) ? githubStep : { at: "skipped" },
          projects: bots.map((r) => ({ key: r.key, name: r.project.title, busy: r.working, line: projectLine(r.running, r.working, r.project.lastActivityAt, now) })),
        }
      : { who: "owner", path: self ? "self" : "cloud", team: hub.label, repo, model, run, start, merges };

  // The desktop app's trip to GitHub ends in the browser: the App is read again when the window gets focus back.
  const browsing = githubBusy === true && !onWeb();
  useEffect(() => {
    if (!browsing) return undefined;
    const backHere = () => {
      setGithubBusy(null);
      refetch(["github_app_get"]);
    };
    window.addEventListener("focus", backHere);
    return () => window.removeEventListener("focus", backHere);
  }, [browsing, refetch]);

  /** The desktop app's GitHub: the person's own account through 127.0.0.1, then fleetd's App's install page. */
  const githubHere = async (install: boolean) => {
    setGithubBusy(true);
    writeKept(hub.id, { github: null });
    if (!install && !connected) {
      const out = await window.fleetd.github.connect(hub.id).catch((e: unknown) => ({ ok: false as const, error: { code: "failed", message: errorText(e) } }));
      if (!mounted.current) return;
      if (!out.ok) {
        setGithubBusy(out.error.code === "cancelled" ? null : errorText(new CallError(out.error)));
        return;
      }
      refetch(["github_app_get"]);
      if (!admin || installed) {
        setGithubBusy(null);
        return;
      }
    }
    const out = await window.fleetd.cloud.installGithub(hub.id);
    if (mounted.current && !out.ok) setGithubBusy(errorText(new CallError(out.failure)));
  };

  /** GitHub's trip, from this tab; `install`: its install page again, to choose more repositories. */
  const goGithub = (install: boolean) => {
    if (!onWeb()) {
      void githubHere(install);
      return;
    }
    setGithubBusy(true);
    writeKept(hub.id, { github: null });
    const backTo = `${window.location.pathname}${toHash(startScreen(hub.id))}`;
    void window.fleetd.cloud.connectGithub(hub.id, { back: backTo, ...(install ? { install } : {}) }).then((out) => {
      if (out.ok) return;
      setGithubBusy(out.connected === true ? null : out.failure.fix === undefined ? out.failure.message : `${out.failure.message} ${out.failure.fix}`);
      if (out.connected === true) refetch(["github_app_get"]);
    });
  };

  const actions: StartActions = {
    onConnectHere: () => {
      setHere("opening");
      void window.fleetd.cloud.connectComputer(hub.id).then(
        (out) => mounted.current && setHere(out.ok ? "opened" : { error: out.message }),
        (e: unknown) => mounted.current && setHere({ error: errorText(e) }),
      );
    },
    onModelUse: (provider) => writeKept(hub.id, { model: provider ?? null, modelOpen: null, modelLater: null }),
    onModelChange: () => writeKept(hub.id, { modelOpen: true, modelLater: null }),
    onModelLater: (provider) => writeKept(hub.id, { model: provider, modelLater: true, modelOpen: null }),
    onGithub: () => goGithub(false),
    onGithubRepos: () => goGithub(true),
    onQuery: setQuery,
    onPick: (picked) => writeKept(hub.id, { repo: picked ?? "" }),
    onRepoChange: () => writeKept(hub.id, { repo: null }),
    onPlan: (key) => writeKept(hub.id, { plan: key }),
    onBusiness: setBusiness,
    onOwn: (mine) => writeKept(hub.id, { own: mine ? true : null }),
    onMerges: setMerges,
    onStart: () => {
      setStartError(null);
      if (run.at !== "buy") {
        makeBot();
        return;
      }
      // Nothing bought yet: Stripe's checkout for the plan picked, back to this page, which then starts the bot.
      setOpening(true);
      writeKept(hub.id, { starting: true });
      void window.fleetd.cloud.billingOpen(hub.id, { plan: run.picked, return: BACK_HERE, ...(run.business === true ? { business: true as const } : {}) }).then((out) => {
        if (!mounted.current) return;
        setOpening(false);
        if (!out.ok) {
          writeKept(hub.id, { starting: null });
          setStartError(out.failure.fix === undefined ? out.failure.message : `${out.failure.message} ${out.failure.fix}`);
        }
      });
    },
    onEmpty: () => {
      openAddProject();
    },
    onOpen: (key) => {
      const at = key.indexOf("/");
      navigate({ id: "project", project: { machineId: key.slice(0, at), projectId: key.slice(at + 1) }, message: null, at: hub.id });
    },
    onSkip: () => {
      skipHere(hub.id);
      writeKept(hub.id, { later: true });
      // Kept with the person too, so another browser or device doesn't open on Get started again.
      if (!self) void window.fleetd.cloud.startLater?.(hub.id);
      navigate({ id: "home", at: hub.id });
    },
  };
  return { view, actions, later: kept.later === true };
}

/** Why New bot's flow didn't make the bot, in its words: its create failed, or it wouldn't go; null while neither. */
const addFailure = (ui: AddUi): string | null => {
  const p = ui.add.phase;
  if (p.kind === "failed") return p.fix === undefined ? p.message : `${p.message} ${p.fix}`;
  return p.kind === "form" ? (ui.refused ?? null) : null;
};

/** Get started's steps left for the You menu's quiet row and Settings' Setup guide row: a cloud team's, or a self-hosted workspace's owner or admin's; null until its state is read. */
export const useStartLeft = (): number | null => {
  const { view } = useStart(false);
  // A member of a self-hosted workspace has no steps of their own: its GitHub is the workspace's, set up by an admin.
  const self = useHub().cloud !== true;
  return view === null ? null : self && view.who === "teammate" ? 0 : stepsLeft(view);
};
