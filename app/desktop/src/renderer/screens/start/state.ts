// Get started's view from the team's own state (model.ts says what each step waits on): the hub's machines and
// whether their claude is logged in, the hub's Tailscale device (tailnet_get) and its Claude API key
// (claude_accounts_get), the person's GitHub and the App's installations (github_app_get), the team's
// bots, the repositories the App reaches (the cloud's GITHUB_REPOS_PATH), New bot's flow while it makes one. The two
// things only this browser knows, a skipped GitHub and Skip for now, are kept in its storage per team. Shown only on a
// fleetd cloud team (kept.ts hasStart); the self-hosted hub keeps its own first run (setup/FirstRun).
import { useEffect, useMemo, useRef, useState } from "react";
import type { ClaudeAccountRequest } from "../../../shared/ipc";
import type { MachineJoinOutput } from "../../../shared/contracts";
import type { CloudRepo } from "../../../shared/cloud";
import { CallError } from "../../src/data/queries";
import { useData, useHub, useToolQuery } from "../../src/data/react";
import { selectShownProjects } from "../../src/data/selectors";
import { onWeb } from "../../src/web";
import { useHubRole } from "../admin/role";
import { MACHINE_WAIT_MS } from "../admin/machines";
import { openAddProject, startBot, type AddUi } from "../projects/store";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { navigate } from "../shell/navigation";
import { toHash } from "../shell/routes";
import {
  claudeLoggedOut,
  claudeStepOf,
  lineWithIdentity,
  projectLine,
  pushedWords,
  stepsLeft,
  type ComputerStep,
  type GithubStep,
  type HereChoice,
  type KeyState,
  type ProjectStep,
  type StartView,
  type TailscaleStep,
} from "./model";
import { hasStart, skipHere, startScreen, takeGithubReturn, useKept, writeKept } from "./kept";
import type { StartActions } from "./StartPage";
import { specOf } from "../../../shared/providers";
import { hostedProblem, runnerNeedsClaude, useWaitedOut } from "../setup/hostedWait";
import { useBilling } from "../admin/billingQuery";
import { topLine } from "../../../shared/billing";

/** What Get started calls fleetd's own computers, where a cloud team's agents run once they are on. */
const COMPUTERS = "fleetd's computers";

const noInput = {};

type Login =
  | {
      readonly machineId: string;
      readonly login: "starting" | "code" | "checking";
      readonly url?: string;
      readonly opened?: boolean;
      readonly error?: string;
    }
  | {
      readonly machineId: string;
      readonly login: "start";
      readonly error?: string;
    };

/**
 * The page's view and what its controls do, or null until the hub has said enough to tell. `page`: the page itself is
 * on show, which makes a join line and reads the repositories; the You menu's row asks without them. `add`: New bot's
 * state (projects/store), while the page waits on the bot it started.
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
  // Whether each bot's agents are at work, once the hub's work is read; a bot is listed before that.
  const rows = useData(selectShownProjects);
  const kept = useKept(hub.id);
  const cloudTeam = hasStart(hub);
  const github = useToolQuery("github_app_get", noInput, {
    enabled: cloudTeam,
  });
  const [now] = useState(() => Date.now());

  const bots = useMemo(() => {
    const work = new Map((rows ?? []).map((r) => [r.key, r]));
    return Object.entries(projects)
      .filter(([, p]) => p.archivedAt === undefined)
      .map(([key, project]) => ({
        key,
        project,
        running: work.get(key)?.running ?? 0,
        working: work.get(key)?.working ?? false,
      }))
      .sort((a, b) => a.project.title.localeCompare(b.project.title) || a.key.localeCompare(b.key));
  }, [projects, rows]);
  // An owner or admin of the team, who has its steps to take; a bot made doesn't take them (S5): once none is left, they
  // see the team's bots as a teammate does.
  const admin = cloudTeam && hub.invited !== true && role.administers && !role.pending;
  // The team's computers: neither the agents' Mac nor the hub's runner for hosted sandboxes, which is none.
  const listed = Object.values(machines).filter((m) => m.agentsMac !== true && m.runner !== true);
  const runnerMachine = Object.values(machines).find((m) => m.runner === true);

  // GitHub's trip comes back to this page with what it ended on.
  const [back] = useState(() => (page ? takeGithubReturn() : null));
  useEffect(() => {
    if (back === null) return;
    if (back.at === "requested") writeKept(hub.id, { github: "requested" });
    else if (back.at !== "failed") writeKept(hub.id, { github: null });
    refetch(["github_app_get"]);
  }, [back, hub.id, refetch]);

  // The join line, made while nothing runs agents, and again each time its code runs out.
  // fleetd's computers, once the cloud has them on (GET /billing/v1): where agents run, never a key of the team's own.
  // Read before anything else, so no join line is made for a team whose agents run on them already.
  const billing = useBilling(admin && live);
  const provided = billing.data?.providedOn === true ? billing.data : undefined;
  const held = provided === undefined ? null : topLine(provided);
  const settled = !billing.isLoading;
  // Before that, a hosted provider connected in Settings on the team's own key still counts: its connection and last check.
  const sandboxes = useToolQuery("sandbox_get", noInput, { enabled: admin && live && settled && provided === undefined });
  const hosted = sandboxes.data?.providers.find((p) => p.connected && p.check?.ok === true);
  // Held fleetd's computers (no plan or credits yet) leave a computer of the team's own as the free way, side by side.
  const wantLine = page && admin && live && settled && !sandboxes.isLoading && (provided === undefined ? hosted === undefined : held !== null) && listed.length === 0;
  const [join, setJoin] = useState<{
    readonly out: MachineJoinOutput | null;
    readonly error?: string;
  }>({ out: null });
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!wantLine) return undefined;
    let timer: number | undefined;
    // Off once the computer joins (or the page goes): a line still being made then makes no next one.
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

  // Claude's login on the machine that joined: Log in, its page, the code.
  const [login, setLogin] = useState<Login | null>(null);
  const [loggedIn, setLoggedIn] = useState<ReadonlySet<string>>(() => new Set());
  const loggedOut = listed.find((m) => claudeLoggedOut(m) && !loggedIn.has(m.machineId));
  // Joined, but degraded for another reason than Claude's login (claude not installed, say): the hub says why and how.
  const unusable = listed.find((m) => m.status === "degraded" && !claudeLoggedOut(m) && !loggedIn.has(m.machineId));
  const ready = listed.find((m) => m.status === "online" && !claudeLoggedOut(m)) ?? listed.find((m) => loggedIn.has(m.machineId) && m.status !== "offline") ?? null;
  // Joined before, and off now: agents can't run there until it's back.
  const offline = listed.find((m) => m.status === "offline");
  // The computer agents run on: ready, or joined with its claude logged out (the hub's key may reach it).
  const joined = ready ?? loggedOut ?? null;

  const providerName = provided !== undefined ? COMPUTERS : hosted === undefined ? "" : specOf(hosted.provider).name;
  // The hosted sandboxes wait on a Claude account (the hub's runner says so): the Claude step's, not this one's.
  const needsClaude = runnerNeedsClaude(runnerMachine);
  const hostedWaits = ready === null && hosted !== undefined && listed.length === 0 && runnerMachine?.status !== "online" && !needsClaude;
  // Not ready within the wait: why, its fix, and Try again (the provider's key tested again).
  const hostedWait = useWaitedOut(admin && hostedWaits);
  const [hostedTrying, setHostedTrying] = useState(false);
  const [hostedTried, setHostedTried] = useState<string | null>(null);
  const hostedFailed = hostedWait.over && hosted !== undefined ? hostedProblem(hosted, runnerMachine, hub.cloud === true) : undefined;
  const computer: ComputerStep =
    ready !== null
      ? { at: "ready", machine: ready.name }
      : provided !== undefined && held === null
        ? { at: "hosted", provider: COMPUTERS }
      : provided === undefined && hosted !== undefined && listed.length === 0
        ? !hostedWaits
          ? { at: "hosted", provider: providerName }
          : hostedFailed !== undefined
            ? { at: "hosted_failed", provider: providerName, reason: hostedFailed.reason, fix: hostedTried ?? hostedFailed.fix, ...(hostedTrying ? { trying: true } : {}) }
            : { at: "hosted_wait", provider: providerName }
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
                  // A new team's are just not bought yet: no warning for that, only for ones that stopped.
                  ...(provided === undefined || held === null
                    ? {}
                    : { computers: { canBuy: provided.canBuy, ...(provided.held === "none" ? {} : { message: held.message }) } }),
                };

  // Tailscale, a line of Where agents run: the hub's one device, on a hub that runs it. Read here rather than
  // through Settings' row (settings/Tailscale.tsx), which the You menu's first load would then carry.
  const tailnetRead = useToolQuery("tailnet_get", noInput, { enabled: admin && live });
  const tailnetState = tailnetRead.data;
  const [tailnetBusy, setTailnetBusy] = useState(false);
  const [tailnetProblem, setTailnetProblem] = useState<string | null>(null);
  const [tailnetCancelling, setTailnetCancelling] = useState(false);
  const cancelling = tailnetCancelling ? { cancelling: true as const } : {};
  // The person signs in on Tailscale's page: the hub's state is read again until it isn't waiting on them.
  const tailnetWaits = tailnetState?.status === "login" || tailnetState?.status === "approve" || tailnetState?.status === "starting";
  useEffect(() => {
    if (!tailnetWaits) return undefined;
    const timer = window.setInterval(() => refetch(["tailnet_get"]), 2_000);
    return () => window.clearInterval(timer);
  }, [tailnetWaits, refetch]);
  const tailscale: TailscaleStep | undefined =
    tailnetState === undefined || (tailnetState.status === "off" && tailnetState.problem !== undefined)
      ? undefined
      : tailnetState.status === "connected"
        ? { at: "done", tailnet: tailnetState.tailnet ?? "Connected" }
        : tailnetState.status === "login" || tailnetState.status === "starting"
          ? { at: "signin", ...(tailnetState.loginUrl === undefined ? {} : { url: tailnetState.loginUrl }), ...cancelling }
          : tailnetState.status === "approve"
            ? { at: "approve", ...cancelling }
            : {
                at: "todo",
                ...(tailnetBusy ? { busy: true } : {}),
                ...(tailnetProblem !== null ? { error: tailnetProblem } : tailnetState.status === "failed" && tailnetState.problem !== undefined ? { error: tailnetState.problem } : {}),
              };

  // Claude: the hub's API key (with its endpoint) reaches every place; else each place's own way in.
  const accounts = useToolQuery("claude_accounts_get", noInput, { enabled: admin && live });
  const [keyState, setKeyState] = useState<KeyState | undefined>(undefined);
  const withKey = keyState === undefined ? {} : { key: keyState };
  // The key's Test, run here once for each key saved without one (just now, or elsewhere): the hub keeps how it went
  // as the key's last Test; one that couldn't run at all (no machine holding it online) says why, here only.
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
    computer,
    provider: providerName,
    login:
      loggedOut === undefined
        ? null
        : {
            at: "login",
            machine: loggedOut.name,
            login: login?.machineId === loggedOut.machineId ? login.login : "start",
            ...(login?.machineId === loggedOut.machineId && login.login !== "start" && login.url !== undefined ? { url: login.url } : {}),
            ...(login?.machineId === loggedOut.machineId && login.login !== "start" && login.opened === false ? { opened: false } : {}),
            ...(login?.machineId === loggedOut.machineId && login.error !== undefined ? { error: login.error } : {}),
            ...withKey,
          },
    ...withKey,
  });

  // Their bots for a teammate, and for an admin whose team has bots and runs agents with Claude reaching them.
  const teammate = !admin || (bots.length > 0 && (computer.at === "ready" || computer.at === "hosted") && claude.at === "done");
  const owner = admin && !teammate;

  // GitHub: the person's own connection, and for an owner the App installed on the team.
  const [githubBusy, setGithubBusy] = useState<string | null | true>(null);
  const me = github.data?.me;
  const connected = me !== undefined && me.lapsed !== true;
  const installed = (github.data?.app?.installations?.length ?? 0) > 0;
  const githubError = typeof githubBusy === "string" ? githubBusy : back?.at === "failed" ? back.why : undefined;
  const githubStep: GithubStep =
    githubBusy === true
      ? { at: "waiting" }
      : connected && (teammate || installed)
        ? { at: "done", login: me.login }
        : kept.github !== undefined
          ? { at: kept.github }
          : {
              at: "todo",
              ...(githubError === undefined ? {} : { error: githubError }),
            };

  // The repositories, once there is something to read them with.
  const wantRepos = page && owner && githubStep.at === "done";
  const [repos, setRepos] = useState<{
    readonly list: readonly CloudRepo[] | null;
    readonly problem?: string;
    readonly none?: true;
    readonly truncated?: true;
  }>({ list: null });
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (!wantRepos) return;
    void window.fleetd.cloud.githubRepos(hub.id).then((out) => {
      if (!mounted.current) return;
      if (out.ok) setRepos({ list: out.repos, ...(out.truncated ? { truncated: true as const } : {}) });
      else setRepos(out.none === true ? { list: [], none: true } : { list: [], problem: out.failure.message });
    });
  }, [wantRepos, hub.id]);

  // The bot New bot is making from a pick here, until the hub lists it and its chat opens.
  const creating = add?.add.phase.kind === "creating" ? add.add.phase : null;
  const project: ProjectStep =
    bots[0] !== undefined
      ? { at: "made", name: bots[0].project.title }
      : creating !== null && joined !== null
        ? { at: "adding", what: creating.title, machine: joined.name }
        : {
            at: "pick",
            repos: (repos.list ?? []).map((r) => ({
              owner: r.owner,
              name: r.name,
              pushed: r.pushedAt === undefined ? "" : pushedWords(r.pushedAt, now),
            })),
            query,
            ...(wantRepos && repos.list === null ? { loading: true } : {}),
            ...(repos.problem === undefined ? {} : { problem: repos.problem }),
            ...(repos.truncated === true ? { truncated: true as const } : {}),
            ...(repos.none === true || (repos.list !== null && repos.list.length === 0 && repos.problem === undefined) ? { none: true as const } : {}),
          };

  // An admin's team with bots: the view waits on what says whether a step is left, so it never turns from one to the other.
  const told = (q: { readonly data?: unknown; readonly error: unknown }) => q.data !== undefined || q.error !== null;
  const known = cloudTeam && live && !role.pending && told(github) && (!admin || bots.length === 0 || (settled && told(accounts)));
  const view: StartView | null = !known
    ? null
    : teammate
      ? {
          who: "teammate",
          team: hub.label,
          github: githubStep,
          projects: bots.map((r) => ({
            key: r.key,
            name: r.project.title,
            busy: r.working,
            line: projectLine(r.running, r.working, r.project.lastActivityAt, now),
          })),
        }
      : {
          who: "owner",
          team: hub.label,
          computer,
          ...(tailscale === undefined ? {} : { tailscale }),
          claude,
          ...(tailnetState === undefined ? {} : { tailnet: tailnetState.status === "connected" }),
          github: githubStep,
          project,
        };

  const startLogin = () => {
    if (loggedOut === undefined) return;
    const machineId = loggedOut.machineId;
    // The page that opened: opened again from the click itself, which no browser blocks.
    if (login?.machineId === machineId && login.login === "code" && login.url !== undefined) {
      const { url } = login;
      void window.fleetd.openExternal(url).then((o) => o.ok && setLogin({ machineId, login: "code", url }));
      return;
    }
    setLogin({ machineId, login: "starting" });
    call("machine_claude_login", { machineId }, { timeoutMs: MACHINE_WAIT_MS }).then(
      (out) => {
        if (out.loginUrl === undefined) {
          setLoggedIn((was) => new Set([...was, machineId]));
          setLogin(null);
          return;
        }
        const url = out.loginUrl;
        setLogin({ machineId, login: "code", url });
        // Opened after the machine's answer, outside the click: a browser may block it, and then the page says so.
        void window.fleetd.openExternal(url).then(
          (o) => !o.ok && setLogin((was) => (was?.machineId === machineId && was.login === "code" ? { machineId, login: "code", url, opened: false } : was)),
          () => setLogin((was) => (was?.machineId === machineId && was.login === "code" ? { machineId, login: "code", url, opened: false } : was)),
        );
      },
      (e: unknown) => setLogin({ machineId, login: "start", error: errorText(e) }),
    );
  };

  // The desktop app's trip to GitHub's install page ends in the browser: the App is read again when the window gets
  // focus back from it, and the step stops waiting.
  const browsing = githubBusy === true && !onWeb();
  useEffect(() => {
    if (!browsing) return undefined;
    const back = () => {
      setGithubBusy(null);
      refetch(["github_app_get"]);
    };
    window.addEventListener("focus", back);
    return () => window.removeEventListener("focus", back);
  }, [browsing, refetch]);

  /** The desktop app's GitHub: the person's own account through 127.0.0.1 (as Settings › Accounts), then for an owner
   * fleetd's App's install page in the browser. */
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
      if (teammate || installed) {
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
    onHostedRetry: () => {
      if (hosted === undefined) return;
      setHostedTrying(true);
      setHostedTried(null);
      call("sandbox_test", { provider: hosted.provider }).then(
        () => {
          setHostedTrying(false);
          refetch(["sandbox_get"]);
          hostedWait.again();
        },
        (e: unknown) => {
          setHostedTrying(false);
          setHostedTried(errorText(e));
        },
      );
    },
    onClaudeLogin: startLogin,
    onClaudeCode: (code) => {
      if (loggedOut === undefined || login === null || login.login !== "code" || code.trim() === "") return;
      const { machineId, url } = login;
      setLogin({
        machineId,
        login: "checking",
        ...(url === undefined ? {} : { url }),
      });
      call("machine_claude_login", { machineId, code: code.trim() }, { timeoutMs: MACHINE_WAIT_MS }).then(
        () => {
          setLoggedIn((was) => new Set([...was, machineId]));
          setLogin(null);
        },
        // A used or wrong code is spent: the login starts again.
        (e: unknown) => setLogin({ machineId, login: "start", error: errorText(e) }),
      );
    },
    onGithub: () => goGithub(false),
    onGithubRepos: () => goGithub(true),
    onGithubSkip: () => writeKept(hub.id, { github: "skipped" }),
    onQuery: setQuery,
    onClaudeAccount: () => navigate({ id: "settings", tab: "accounts" }),
    onBilling: () => navigate({ id: "settings", tab: "hub.billing" }),
    onClaudeKey: (saved, key) => {
      if (key.trim() === "") {
        setKeyState({ error: "Paste the API key from the Claude Console." });
        return;
      }
      // Sealed in main to every machine that takes secrets (the agents' Mac never), as Settings › Hub › Setup › Claude.
      const boxes = Object.values(machines)
        .flatMap((m) => (typeof m.boxPubKey === "string" && m.agentsMac !== true ? [{ machineId: m.machineId, boxPubKey: m.boxPubKey }] : []))
        .sort((a, b) => a.machineId.localeCompare(b.machineId));
      const request: ClaudeAccountRequest = { account: "hub_api", key, ...(saved === undefined ? {} : { endpoint: saved }), boxes };
      setKeyState({ busy: true });
      void window.fleetd.secret.claudeAccount(hub.id, request).then(
        (out) => {
          if (!mounted.current) return;
          if (!out.ok) {
            setKeyState({ error: errorText(new CallError(out.error)) });
            return;
          }
          setKeyState(undefined);
          // Read again with no Test yet, which the page then runs: the step ticks once it worked.
          refetch(["claude_accounts_get"]);
        },
        (e: unknown) => mounted.current && setKeyState({ error: errorText(e) }),
      );
    },
    onTailscale: () => {
      setTailnetBusy(true);
      setTailnetProblem(null);
      call("tailnet_connect", noInput, { timeoutMs: 180_000 })
        .then(
          async (st) => {
            if (st.loginUrl === undefined) return;
            const opened = await window.fleetd.openExternal(st.loginUrl);
            if (!opened.ok && mounted.current) setTailnetProblem(opened.message);
          },
          (e: unknown) => mounted.current && setTailnetProblem(`Not connected: ${errorText(e)}`),
        )
        .finally(() => {
          if (mounted.current) setTailnetBusy(false);
          refetch(["tailnet_get"]);
        });
    },
    onTailscaleCancel: () => {
      // A closed sign-in tab left the wait on show through reloads, with no way out (S6).
      setTailnetCancelling(true);
      call("tailnet_disconnect", noInput)
        .then(
          () => undefined,
          (e: unknown) => mounted.current && setTailnetProblem(errorText(e)),
        )
        .finally(() => {
          if (mounted.current) setTailnetCancelling(false);
          refetch(["tailnet_get"]);
        });
    },
    onTailscaleOpen: () => {
      // Approval waits in Tailscale's admin console.
      const url = tailnetState?.status === "approve" ? "https://login.tailscale.com/admin/machines" : tailnetState?.loginUrl;
      if (url !== undefined) void window.fleetd.openExternal(url);
    },
    onRepo: (owner, name) => {
      // On the computer, else in the hosted sandboxes (the hub's runner).
      const on = joined?.machineId ?? (computer.at === "hosted" ? runnerMachine?.machineId : undefined);
      if (on !== undefined)
        startBot(on, {
          kind: "clone",
          repo: `${owner}/${name}`,
        });
    },
    onEmpty: () => {
      const on = joined?.machineId ?? (computer.at === "hosted" ? runnerMachine?.machineId : undefined);
      openAddProject(on === undefined ? undefined : { text: "", machine: on });
    },
    onOpen: (key) => {
      const at = key.indexOf("/");
      navigate({
        id: "project",
        project: { machineId: key.slice(0, at), projectId: key.slice(at + 1) },
        message: null,
        at: hub.id,
      });
    },
    onSkip: () => {
      skipHere(hub.id);
      writeKept(hub.id, { later: true });
      // Kept with the person too, so another browser or device doesn't open on Get started again.
      void window.fleetd.cloud.startLater?.(hub.id);
      navigate({ id: "home", at: hub.id });
    },
  };
  return { view, actions, later: kept.later === true };
}

/** Get started's steps left for the You menu's quiet row: 0 anywhere but a fleetd cloud team (kept.ts hasStart). */
export const useStartLeft = (): number => {
  const { view } = useStart(false);
  return view === null ? 0 : stepsLeft(view);
};
