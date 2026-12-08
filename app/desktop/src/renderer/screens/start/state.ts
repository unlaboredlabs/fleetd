// Get started's view from the workspace's own state (model.ts says what each step waits on): the person's GitHub and
// the App's installations (github_app_get), the repositories the App reaches (the cloud's GITHUB_REPOS_PATH), Claude
// (claude_accounts_get), the workspace's billing (GET /billing/v1) and machines, its bots, New bot's flow while it makes
// one. What only this browser knows (the repo picked, a computer of their own asked for, the plan picked, a Start that
// went to Stripe's checkout, Skip for now) is kept in its storage per workspace (kept.ts).
//
// Both paths are here, the same three steps. A self-hosted workspace's (`self`) runs on its own machine, Claude is that
// machine's login (or the workspace's API key), and its repos are the machine's checkouts and what gh lists there
// (project_discover); a cloud team's are fleetd's App's, on fleetd's computers or one of its own.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ClaudeAccountRequest } from "../../../shared/ipc";
import type { MachineJoinOutput } from "../../../shared/contracts";
import type { CloudRepo } from "../../../shared/cloud";
import { topLine } from "../../../shared/billing";
import { CallError } from "../../src/data/queries";
import { useData, useHub, useToolQuery } from "../../src/data/react";
import { selectShownProjects } from "../../src/data/selectors";
import { onWeb } from "../../src/web";
import { useHubRole } from "../admin/role";
import { MACHINE_WAIT_MS } from "../admin/machines";
import { useBilling } from "../admin/billingQuery";
import { openAddProject, startBot, type AddUi } from "../projects/store";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { boxesOf } from "../settings/claudeModel";
import { agySignInWait, SIGN_IN_WAIT_MS, signInFailed } from "../settings/GoogleSignIn";
import { RUNNER_ID } from "../../../shared/providers";
import { settingsPath } from "../../../shared/settingsPages";
import { navigate } from "../shell/navigation";
import { toHash } from "../shell/routes";
import {
  claudeLoggedOut,
  claudeStepOf,
  defaultProvider,
  profilePlan,
  runsOnOf,
  STARTING_NOTE,
  dollars,
  googleStepOf,
  modelDone,
  pickedStep,
  PROVIDER_NAMES,
  lineWithIdentity,
  projectLine,
  pushedWords,
  runReady,
  stepsLeft,
  type ComputerStep,
  type GithubStep,
  type GoogleFacts,
  type HereChoice,
  type KeyState,
  type ModelProvider,
  type ModelStep,
  type OpenaiStep,
  type PlanChoice,
  type SignIn,
  type RepoStep,
  type RunStep,
  type StartStep,
  type StartView,
} from "./model";
import { hasStart, skipHere, startScreen, takeBillingBack, takeGithubReturn, useKept, writeKept } from "./kept";
import type { StartActions } from "./StartPage";

/** The facts of OpenAI's step (read from openai_status and model_accounts_get). */
interface OpenaiFacts {
  /** Both answered (or failed: then only the key is offered). */
  readonly known: boolean;
  /** The person's own ChatGPT sign-in when leads run on it (no workspace key): its plan ("ChatGPT Plus"). */
  readonly signedIn: string | null;
  /** The workspace's OpenAI key, as Google's. */
  readonly teamKey: GoogleFacts["teamKey"];
  /** The ChatGPT sign-in as its steps stand; null: no computer agents run on can take one now. */
  readonly signIn: SignIn | null;
  readonly key?: KeyState;
  readonly laterOk?: boolean;
}

/** OpenAI's step, done once OpenAI really reaches the agents: a key OpenAI took, or the person's ChatGPT sign-in. */
const openaiStepOf = (f: OpenaiFacts): OpenaiStep => {
  const step = googleStepOf({ ...f, signedIn: null });
  if (step.at === "done") return { at: "done", what: "OpenAI API key" };
  return f.signedIn !== null ? { at: "done", what: `Your ${f.signedIn}` } : step;
};

/** What Get started calls fleetd's own computers, where a cloud team's agents run once they are bought. */
const COMPUTERS = "fleetd's computers";
/** A bot made without a repo is named this: the person renames it whenever they like. */
const NO_REPO_NAME = "first-bot";
/** How often Stripe's word is looked for once its checkout came back paid. */
const PAID_POLL_MS = 2_500;
/** Where Stripe's checkout comes back to: this page, which then starts the bot. */
const BACK_HERE = "/#/start";

const noInput = {};
const OPENAI = { provider: "openai" } as const;
/** Whose sign-in link it is, in a failed start's words. */
const SIGN_IN_OF: Record<ModelProvider, string> = { claude: "Claude", google: "Google", openai: "ChatGPT" };

/** A query answered, or failed. */
const told = (q: { readonly data?: unknown; readonly error: unknown }) => q.data !== undefined || q.error !== null;

/** A sign-in under way on a computer: Claude's login (a computer's own, or on fleetd's computers) or Google's. */
interface Signing {
  readonly flow: ModelProvider;
  readonly machineId: string;
  readonly login: SignIn["login"];
  readonly url?: string;
  readonly opened?: boolean;
  readonly error?: string;
}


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
  /** Whether the page went away while a call was out (a function: a check before an await doesn't hold after it). */
  const gone = () => !mounted.current;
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

  // A sign-in under way (Claude's login on a computer, or Google's): Sign in, its page, the code.
  const [signing, setSigning] = useState<Signing | null>(null);
  const [loggedIn, setLoggedIn] = useState<ReadonlySet<string>>(() => new Set());
  const loggedOut = listed.find((m) => claudeLoggedOut(m) && !loggedIn.has(m.machineId));
  const unusable = listed.find((m) => m.status === "degraded" && !claudeLoggedOut(m) && !loggedIn.has(m.machineId));
  const ready = listed.find((m) => m.status === "online" && !claudeLoggedOut(m)) ?? listed.find((m) => loggedIn.has(m.machineId) && m.status !== "offline") ?? null;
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
      ? { at: "fleetd", what: provided.plan !== null ? `${provided.plan.name} plan` : `${dollars(Math.max(0, provided.credits.leftCents))} of credits` }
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

  // ── Model: Claude or Antigravity ──────────────────────────────────────────────────────────────────────────────
  /** A sign-in's steps as the page shows them, for one flow on one computer. */
  const signInOf = (flow: ModelProvider, machineId: string, machine: string): SignIn => {
    const s = signing?.flow === flow && signing.machineId === machineId ? signing : null;
    // A cloud workspace's OpenAI link comes from the cloud's own server, whatever computer keeps the sign-in.
    const computer = flow === "openai" && !self ? { server: true } : machineId === RUNNER_ID || machines[machineId]?.runner === true ? { computer: true } : {};
    if (s === null) return { machine, ...computer, login: "start" };
    return {
      machine,
      ...computer,
      login: s.login,
      ...(s.login !== "start" && s.url !== undefined ? { url: s.url } : {}),
      ...(s.login !== "start" && s.opened === false ? { opened: false } : {}),
      ...(s.error === undefined ? {} : { error: s.error }),
    };
  };
  // On the cloud, a sign-in runs on fleetd's computers, which need a plan or credits first: before that it comes after
  // Start's checkout (laterOk), so nobody needs a terminal.
  const bought = !self && !own && run.at === "fleetd";
  const laterOk = !self && !own && run.at === "buy";

  // Claude.
  const accounts = useToolQuery("claude_accounts_get", noInput, { enabled: admin && live });
  const [keyState, setKeyState] = useState<KeyState | undefined>(undefined);
  const [tokenState, setTokenState] = useState<KeyState | undefined>(undefined);
  const withKey = keyState === undefined ? {} : { key: keyState };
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
  const claude = claudeStepOf({
    hubKey:
      hubApi === undefined
        ? false
        : hubApi.lastTest?.ok === true
          ? "works"
          : hubApi.lastTest !== undefined
            ? { failed: hubApi.lastTest.error ?? "Claude refused this key." }
            : testThrew?.of === hubApi.updatedAt
              ? { failed: testThrew.error }
              : "testing",
    leadsRunOn: accounts.data?.leadsRunOn.kind,
    ready: ready?.name ?? null,
    hosted: !own,
    joined: joined !== null,
    provider: COMPUTERS,
    login: loggedOut === undefined ? null : { at: "login", ...signInOf("claude", loggedOut.machineId, loggedOut.name), ...withKey },
    ...withKey,
    ...(tokenState === undefined ? {} : { token: tokenState }),
    ...(bought ? { signIn: signInOf("claude", RUNNER_ID, COMPUTERS) } : {}),
    ...(laterOk ? { laterOk } : {}),
  });

  // Antigravity (Google): where it is signed in, and the workspace's Gemini key with its last Test.
  const google = useToolQuery("antigravity_status", noInput, { enabled: admin && live });
  const [googleSigned, setGoogleSigned] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [geminiState, setGeminiState] = useState<KeyState | undefined>(undefined);
  const teamKey = google.data?.teamKey;
  const [geminiThrew, setGeminiThrew] = useState<{ readonly of: string; readonly error: string } | null>(null);
  const geminiUntested = page && admin && teamKey !== undefined && teamKey.lastTest === undefined && geminiState?.busy !== true ? teamKey.updatedAt : null;
  useEffect(() => {
    if (geminiUntested === null) return;
    call("gemini_key_test", {}, { timeoutMs: 60_000 }).then(
      () => mounted.current && refetch(["antigravity_status"]),
      (e: unknown) => mounted.current && setGeminiThrew({ of: geminiUntested, error: errorText(e) }),
    );
  }, [geminiUntested, call, refetch]);
  /** A computer's name as the page says it: fleetd's computers for the cloud's own. */
  const nameOf = (machineId: string): string => (machineId === RUNNER_ID || machines[machineId]?.runner === true ? COMPUTERS : (machines[machineId]?.name ?? machineId));
  const googleMachines = google.data?.machines ?? [];
  const signedOn = [...googleSigned.keys()][0] ?? googleMachines.find((m) => m.signedIn !== undefined)?.machineId;
  // The computer a Google sign-in goes to: the workspace's own; on the cloud, a computer of the person's own, or
  // fleetd's computers once bought.
  const googleTarget = self
    ? (googleMachines.find((m) => m.machineId === selfMachine?.machineId) ?? googleMachines[0])?.machineId
    : own
      ? googleMachines.find((m) => m.machineId === joined?.machineId)?.machineId
      : bought
        ? (googleMachines.find((m) => m.machineId === RUNNER_ID || machines[m.machineId]?.runner === true)?.machineId ?? RUNNER_ID)
        : undefined;
  const googleStep = googleStepOf({
    known: google.data !== undefined || google.error !== null,
    signedIn: signedOn === undefined ? null : nameOf(signedOn),
    teamKey:
      teamKey === undefined
        ? false
        : teamKey.lastTest?.ok === true
          ? "works"
          : teamKey.lastTest !== undefined
            ? { failed: teamKey.lastTest.error ?? "Google refused this key." }
            : geminiThrew?.of === teamKey.updatedAt
              ? { failed: geminiThrew.error }
              : "testing",
    signIn: googleTarget === undefined ? null : signInOf("google", googleTarget, nameOf(googleTarget)),
    ...(geminiState === undefined ? {} : { key: geminiState }),
    laterOk,
  });

  // OpenAI (fx.sh): the workspace's OpenAI key with its last Test, and the person's own ChatGPT sign-in, which leads run
  // on while the workspace has no key (model_accounts_get's leadsRunOn).
  const openaiKeys = useToolQuery("openai_status", noInput, { enabled: admin && live });
  const openaiAccounts = useToolQuery("model_accounts_get", OPENAI, { enabled: admin && live });
  const [openaiSigned, setOpenaiSigned] = useState<string | null>(null);
  const [openaiState, setOpenaiState] = useState<KeyState | undefined>(undefined);
  const [openaiThrew, setOpenaiThrew] = useState<{ readonly of: string; readonly error: string } | null>(null);
  const openaiKey = openaiKeys.data?.teamKey;
  const openaiUntested = page && admin && openaiKey !== undefined && openaiKey.lastTest === undefined && openaiState?.busy !== true ? openaiKey.updatedAt : null;
  useEffect(() => {
    if (openaiUntested === null) return;
    call("openai_key_test", {}, { timeoutMs: 120_000 }).then(
      () => mounted.current && refetch(["openai_status"]),
      (e: unknown) => mounted.current && setOpenaiThrew({ of: openaiUntested, error: errorText(e) }),
    );
  }, [openaiUntested, call, refetch]);
  const leadsOn = openaiAccounts.data?.leadsRunOn;
  const mine = openaiAccounts.data?.me;
  const leadsOnMine = leadsOn?.kind === "account" && leadsOn.account.kind === "person" && leadsOn.account.personId === mine?.person.personId;
  const openaiStep = openaiStepOf({
    known: told(openaiKeys) && told(openaiAccounts),
    signedIn: openaiSigned ?? (leadsOnMine ? (mine.subscription?.plan ?? "ChatGPT sign-in") : null),
    teamKey:
      openaiKey === undefined
        ? false
        : openaiKey.lastTest?.ok === true
          ? "works"
          : openaiKey.lastTest !== undefined
            ? { failed: openaiKey.lastTest.error ?? "OpenAI refused this key." }
            : openaiThrew?.of === openaiKey.updatedAt
              ? { failed: openaiThrew.error }
              : "testing",
    // The hub picks the computer a ChatGPT sign-in is kept on: one agents run on, as Google's.
    signIn: googleTarget === undefined ? null : signInOf("openai", googleTarget, nameOf(googleTarget)),
    ...(openaiState === undefined ? {} : { key: openaiState }),
    laterOk,
  });

  // Which one: picked here, else the one already connected, else the one the workspace's default runs on.
  const profilesNow = useToolQuery("profiles_list", noInput, { enabled: admin && live });
  const provider =
    kept.model ?? defaultProvider({ claude: claude.at === "done", google: googleStep.at === "done", openai: openaiStep.at === "done" }, runsOnOf(profilesNow.data?.profiles));
  const steps = { claude, google: googleStep, openai: openaiStep };
  const model: ModelStep = {
    picked: provider,
    ...steps,
    ...(kept.modelOpen === true ? { open: true as const } : {}),
    ...(kept.modelLater === true && laterOk && pickedStep({ picked: provider, ...steps }).at !== "done" ? { later: true as const } : {}),
  };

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
          : { at: "todo", ...(githubError === undefined ? {} : { error: githubError }) };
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
        const [owner, name] = r.repo !== undefined ? r.repo.split("/") : [r.path.split("/").slice(-2, -1)[0] ?? "", r.name];
        const key = `${owner ?? ""}/${name ?? r.name}`;
        if (paths.has(key)) continue;
        paths.set(key, r.path);
        list.push({ owner: owner ?? "", name: name ?? r.name, pushed: "On this machine" });
      }
    }
    for (const g of discover.data?.github.repos ?? []) {
      if (paths.has(g.repo) || list.some((r) => `${r.owner}/${r.name}` === g.repo)) continue;
      const [owner = "", name = g.repo] = g.repo.split("/");
      list.push({ owner, name, pushed: g.pushedAt === undefined ? "" : pushedWords(g.pushedAt, now) });
    }
    return { paths, list };
  }, [discover.data, now]);
  const selfRepo: RepoStep =
    kept.repo !== undefined
      ? { at: "picked", repo: kept.repo === "" ? null : kept.repo }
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
  // The workspace's profiles being put on the picked model, before the bot is made.
  const [preparing, setPreparing] = useState<string | null>(null);
  const creating = add?.add.phase.kind === "creating" ? add.add.phase : null;
  const start: StartStep =
    bots[0] !== undefined
      ? { at: "made", name: bots[0].project.title }
      : creating !== null
        ? { at: "adding", what: creating.title }
        : preparing !== null
          ? { at: "adding", what: preparing }
        : opening
          ? { at: "checkout" }
          : { at: "todo", ...(startError === null ? {} : { error: startError }) };

  /**
   * The new bot on the model picked (Settings › Providers), as `profilePlan` says: on a workspace still on the default it
   * started with, a profile on it becomes the default and the lead's, so the lead, its agents and their reviews run on
   * what was connected; on one whose default a person set, nothing of the workspace's changes and only this bot's lead
   * runs on it (project_add's leadProfile). Returns that profile's name for the bot, else undefined.
   */
  const runOn = async (provider: ModelProvider): Promise<string | undefined> => {
    const list = await call("profiles_list", {});
    const plan = profilePlan(list.profiles, list.models, provider);
    if (plan === null) throw new Error(`The workspace offers no ${PROVIDER_NAMES[provider]} model yet. Add a profile in ${settingsPath(!self, "Providers")}.`);
    switch (plan.kind) {
      case "none":
        return undefined;
      case "use":
        await call("profile_update", { id: plan.id, default: true, lead: true });
        return undefined;
      case "bot":
        return plan.name;
      case "make":
        await call(
          "profile_create",
          plan.forBot
            ? { name: plan.name, note: `${PROVIDER_NAMES[provider]}, connected in Get started.`, model: plan.model, effort: "high" }
            : { name: plan.name, note: STARTING_NOTE, model: plan.model, effort: "high", default: true, lead: true },
        );
        return plan.forBot ? plan.name : undefined;
    }
  };

  /** The bot made, on the computer it runs on (fleetd's runner, or the person's own), on the model picked. */
  const makeBot = () => {
    const on = self ? selfMachine?.machineId : run.at === "own" ? joined?.machineId : runnerMachine?.machineId;
    if (on === undefined) {
      setStartError(`${COMPUTERS} aren't ready for this workspace yet. Try again in a minute.`);
      return;
    }
    const picked = repo.at === "picked" ? repo.repo : null;
    writeKept(hub.id, { starting: null });
    // A checkout already on the machine is added where it is; anything else is cloned.
    const path = picked === null ? undefined : local.paths.get(picked);
    setPreparing(picked ?? NO_REPO_NAME);
    void runOn(model.picked).then(
      (leadProfile) => {
        if (!mounted.current) return;
        setPreparing(null);
        startBot(on, picked === null ? null : path !== undefined ? { kind: "folder", path } : { kind: "clone", repo: picked }, {
          ...(picked === null ? {} : { intro: true as const }),
          ...(leadProfile === undefined ? {} : { leadProfile }),
          ...(merges === "fleetd" ? { merges: "fleetd" as const } : {}),
          ...(picked === null ? { name: NO_REPO_NAME } : {}),
        });
      },
      (e: unknown) => {
        if (!mounted.current) return;
        setPreparing(null);
        setStartError(`The workspace's profile wasn't put on ${PROVIDER_NAMES[model.picked]}: ${errorText(e)}`);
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
  const teammate = !admin || (bots.length > 0 && runReady(run) && pickedStep(model).at === "done");
  const known = self
    ? live && !role.pending && (!admin || (told(accounts) && told(google) && told(openaiKeys)))
    : cloudTeam && live && !role.pending && told(github) && (!admin || (settled && told(accounts) && told(google) && told(openaiKeys)));
  const view: StartView | null = !known
    ? null
    : teammate
      ? {
          who: "teammate",
          team: hub.label,
          github: githubStep,
          projects: bots.map((r) => ({ key: r.key, name: r.project.title, busy: r.working, line: projectLine(r.running, r.working, r.project.lastActivityAt, now) })),
        }
      : { who: "owner", path: self ? "self" : "cloud", team: hub.label, repo, model, run, start, merges };

  /** The computer a provider's sign-in goes to now: a joined computer's own Claude, Claude on fleetd's computers, or
   * Google's on the computer agents run on. */
  const signTarget = (flow: ModelProvider): string | undefined =>
    flow !== "claude" ? googleTarget : claude.at === "login" ? loggedOut?.machineId : claude.at === "account" && claude.signIn !== undefined ? RUNNER_ID : undefined;

  /** Signed in. Claude on fleetd's computers is the person's own subscription, so it is tested before the step ticks. */
  const signedIn = async (flow: ModelProvider, machineId: string, plan: string | undefined) => {
    if (flow === "google") {
      setGoogleSigned((was) => new Map([...was, [machineId, plan ?? "Google"]]));
      setSigning(null);
      refetch(["antigravity_status"]);
      return;
    }
    if (flow === "openai") {
      setOpenaiSigned(plan ?? "ChatGPT sign-in");
      setSigning(null);
      refetch(["model_accounts_get"]);
      return;
    }
    if (machineId !== RUNNER_ID) {
      setLoggedIn((was) => new Set([...was, machineId]));
      setSigning(null);
      return;
    }
    setSigning({ flow, machineId, login: "checking" });
    const failed = await call("claude_account_test", { account: "mine" }, { timeoutMs: 120_000 }).then(
      (t) => (t.test.ok ? null : (t.test.error ?? "Claude refused the sign-in.")),
      (e: unknown) => errorText(e),
    );
    if (!mounted.current) return;
    if (failed === null) setSigning(null);
    else setSigning({ flow, machineId, login: "start", error: failed });
    refetch(["claude_accounts_get"]);
  };

  /** A provider's sign-in: its CLI's login starts on the computer, which answers the page to sign in at. */
  const startSignIn = (flow: ModelProvider) => {
    const machineId = signTarget(flow);
    if (machineId === undefined) return;
    if (signing?.flow === flow && signing.machineId === machineId && signing.login === "code" && signing.url !== undefined) {
      const { url } = signing;
      void window.fleetd.openExternal(url).then((o) => o.ok && setSigning({ flow, machineId, login: "code", url }));
      return;
    }
    setSigning({ flow, machineId, login: "starting" });
    const asked: Promise<{ readonly url?: string | undefined; readonly plan?: string | undefined }> =
      flow === "claude"
        ? call("machine_claude_login", { machineId }, { timeoutMs: MACHINE_WAIT_MS }).then((out) => ({ url: out.loginUrl }))
        : flow === "openai"
          ? call("model_signin", OPENAI, { timeoutMs: SIGN_IN_WAIT_MS }).then((out) => ({ url: out.loginUrl, plan: out.signedIn }))
          : call("machine_antigravity_login", { machineId }, { timeoutMs: agySignInWait(machineId, machines[machineId]?.runner === true) }).then((out) => ({ url: out.signedIn === undefined ? out.loginUrl : undefined, plan: out.signedIn }));
    asked.then(
      ({ url, plan }) => {
        if (!mounted.current) return;
        if (url === undefined) {
          void signedIn(flow, machineId, plan);
          return;
        }
        setSigning({ flow, machineId, login: "code", url });
        const blocked = () => setSigning((was) => (was?.flow === flow && was.machineId === machineId && was.login === "code" ? { flow, machineId, login: "code", url, opened: false } : was));
        void window.fleetd.openExternal(url).then((o) => !o.ok && blocked(), blocked);
      },
      (e: unknown) => mounted.current && setSigning({ flow, machineId, login: "start", error: signInFailed(SIGN_IN_OF[flow], e) }),
    );
  };

  /** The code the sign-in page showed, which ends the sign-in on the computer. */
  const finishSignIn = (flow: ModelProvider, code: string) => {
    if (signing?.flow !== flow || signing.login !== "code" || code.trim() === "") return;
    const { machineId, url } = signing;
    setSigning({ flow, machineId, login: "checking", ...(url === undefined ? {} : { url }) });
    const asked: Promise<string | undefined> =
      flow === "claude"
        ? call("machine_claude_login", { machineId, code: code.trim() }, { timeoutMs: MACHINE_WAIT_MS }).then(() => undefined)
        : flow === "openai"
          ? call("model_signin", { ...OPENAI, code: code.trim() }, { timeoutMs: MACHINE_WAIT_MS }).then((out) => out.signedIn ?? "ChatGPT sign-in")
          : call("machine_antigravity_login", { machineId, code: code.trim() }, { timeoutMs: MACHINE_WAIT_MS }).then((out) => out.signedIn ?? "Google");
    asked.then(
      (plan) => mounted.current && void signedIn(flow, machineId, plan),
      // A used or wrong code is spent: the sign-in starts again.
      (e: unknown) => mounted.current && setSigning({ flow, machineId, login: "start", error: errorText(e) }),
    );
  };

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

  /** A secret sealed to the workspace's computers, then tested: the step ticks once Claude took it. */
  const saveClaude = (request: ClaudeAccountRequest, set: (s: KeyState | undefined) => void) => {
    if (request.boxes.length === 0) {
      set({ error: `${COMPUTERS} aren't ready to take it yet. Try again in a minute.` });
      return;
    }
    set({ busy: true });
    void window.fleetd.secret.claudeAccount(hub.id, request).then(
      async (out) => {
        if (!mounted.current) return;
        if (!out.ok) {
          set({ error: errorText(new CallError(out.error)) });
          return;
        }
        if (request.account !== "mine") {
          set(undefined);
          refetch(["claude_accounts_get"]);
          return;
        }
        // The person's subscription: tested now, so a token Claude refuses says so here, not at the first message.
        set({ busy: true, testing: true });
        const tested = await call("claude_account_test", { account: "mine" }, { timeoutMs: 120_000 }).then(
          (t) => t,
          (e: unknown) => ({ error: errorText(e) }),
        );
        if (gone()) return;
        const failed = "error" in tested && typeof tested.error === "string" ? tested.error : "test" in tested && !tested.test.ok ? (tested.test.error ?? "Claude refused this token.") : null;
        set(failed === null ? undefined : { error: failed });
        refetch(["claude_accounts_get"]);
      },
      (e: unknown) => mounted.current && set({ error: errorText(e) }),
    );
  };

  /** The workspace's Gemini key, sealed to its computers, then tested: the step ticks once Google took it. */
  const saveGemini = (key: string) => {
    const boxes = boxesOf(machines);
    if (boxes.length === 0) {
      setGeminiState({ error: `${self ? "The workspace's computer isn't" : `${COMPUTERS} aren't`} ready to take it yet. Try again in a minute.` });
      return;
    }
    setGeminiState({ busy: true });
    void window.fleetd.secret.claudeAccount(hub.id, { account: "gemini", key, boxes }).then(
      async (out) => {
        if (!mounted.current) return;
        if (!out.ok) {
          setGeminiState({ error: errorText(new CallError(out.error)) });
          return;
        }
        setGeminiState({ busy: true, testing: true });
        const failed = await call("gemini_key_test", {}, { timeoutMs: 60_000 }).then(
          (t) => (t.test.ok ? null : (t.test.error ?? "Google refused this key.")),
          (e: unknown) => errorText(e),
        );
        if (gone()) return;
        setGeminiState(failed === null ? undefined : { error: failed });
        refetch(["antigravity_status"]);
      },
      (e: unknown) => mounted.current && setGeminiState({ error: errorText(e) }),
    );
  };

  /** The workspace's OpenAI key, sealed to its computers, then tested: the step ticks once OpenAI took it. */
  const saveOpenai = (endpoint: string | undefined, key: string) => {
    const boxes = boxesOf(machines);
    if (boxes.length === 0) {
      setOpenaiState({ error: `${self ? "The workspace's computer isn't" : `${COMPUTERS} aren't`} ready to take it yet. Try again in a minute.` });
      return;
    }
    setOpenaiState({ busy: true });
    void window.fleetd.secret.claudeAccount(hub.id, { account: "openai", key, ...(endpoint === undefined ? {} : { endpoint }), boxes }).then(
      async (out) => {
        if (!mounted.current) return;
        if (!out.ok) {
          setOpenaiState({ error: errorText(new CallError(out.error)) });
          return;
        }
        setOpenaiState({ busy: true, testing: true });
        const failed = await call("openai_key_test", {}, { timeoutMs: 120_000 }).then(
          (t) => (t.test.ok ? null : (t.test.error ?? "OpenAI refused this key.")),
          (e: unknown) => errorText(e),
        );
        if (gone()) return;
        setOpenaiState(failed === null ? undefined : { error: failed });
        refetch(["openai_status"]);
      },
      (e: unknown) => mounted.current && setOpenaiState({ error: errorText(e) }),
    );
  };

  const actions: StartActions = {
    onConnectHere: () => {
      setHere("opening");
      void window.fleetd.cloud.connectComputer(hub.id).then(
        (out) => mounted.current && setHere(out.ok ? "opened" : { error: out.message }),
        (e: unknown) => mounted.current && setHere({ error: errorText(e) }),
      );
    },
    onClaudeLogin: () => startSignIn("claude"),
    onClaudeCode: (code) => finishSignIn("claude", code),
    onGoogleSignIn: () => startSignIn("google"),
    onGoogleCode: (code) => finishSignIn("google", code),
    onGeminiKey: (key) => {
      if (key.trim() === "") {
        setGeminiState({ error: "Paste the API key from Google AI Studio." });
        return;
      }
      saveGemini(key);
    },
    onOpenaiSignIn: () => startSignIn("openai"),
    onOpenaiCode: (code) => finishSignIn("openai", code),
    onOpenaiKey: (endpoint, key) => {
      if (key.trim() === "") {
        setOpenaiState({ error: "Paste the API key from platform.openai.com." });
        return;
      }
      saveOpenai(endpoint, key.trim());
    },
    onModel: (provider) => writeKept(hub.id, { model: provider }),
    onModelUse: (provider) => writeKept(hub.id, { model: provider, modelOpen: null, modelLater: null }),
    onModelChange: () => writeKept(hub.id, { modelOpen: true, modelLater: null }),
    onModelLater: () => writeKept(hub.id, { modelLater: true, modelOpen: null }),
    onClaudeToken: (token) => {
      if (token.trim() === "") return;
      saveClaude({ account: "mine", token: token.trim(), boxes: boxesOf(machines) }, setTokenState);
    },
    onClaudeKey: (saved, key) => {
      if (key.trim() === "") {
        setKeyState({ error: "Paste the API key from the Claude Console." });
        return;
      }
      saveClaude({ account: "hub_api", key, ...(saved === undefined ? {} : { endpoint: saved }), boxes: boxesOf(machines) }, setKeyState);
    },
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
      const on = joined?.machineId ?? runnerMachine?.machineId;
      openAddProject(on === undefined ? undefined : { text: "", machine: on });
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

/** Get started's steps left for the You menu's quiet row and Settings' Setup guide row: a cloud team's, or a self-hosted workspace's owner or admin's; null until its state is read. */
export const useStartLeft = (): number | null => {
  const { view } = useStart(false);
  // A member of a self-hosted workspace has no steps of their own: its GitHub is the workspace's, set up by an admin.
  const self = useHub().cloud !== true;
  return view === null ? null : self && view.who === "teammate" ? 0 : stepsLeft(view);
};
