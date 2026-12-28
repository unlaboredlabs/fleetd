// A repo as GitHub shows it before it is a bot's (src/projects/discover.ts): its default branch, protection, rules,
// rulesets and workflows, through the team's App. Nothing here imports ./index.ts: the github area reads the projects'
// rows, and these load while the projects area's seams do (src/projects/seams.ts).
import type { ProjectInspect } from "fleetd/contracts";
import { build, type GitHubAnswers, noAnswers } from "fleetd/hub/projects/inspect";
import { isGitHubRepo } from "fleetd/shared/git_host";
import type { RepoFacts } from "fleetd/shared/sessions";
import type { Service } from "../area.ts";
import type { Deps, TeamRepo } from "./app.ts";
import { Github, GithubError } from "./client.ts";
import { type At, NoLogin } from "./login.ts";

/** GitHub didn't answer a read. */
export class GitHubUnread extends Error {}

/**
 * What GitHub answers a read: its value, or its HTTP refusal. `unreached`: the team's App doesn't reach the repository
 * (even after reading its installations again), so the refusal is GitHub's answer without a token. `gh`: it is GitHub's
 * answer to the computer's own login too (./login.ts). `noLogin`: nothing was read, as that login is missing or GitHub
 * turned it away; `message` says what to run.
 */
export type GitHubAnswer = { ok: true; value: unknown } | { ok: false; status: number; message: string; unreached?: true; gh?: true; noLogin?: true };

/** A REST read (`repos/{owner}/{repo}`): undefined when the team has no GitHub App; throws `GitHubUnread` when GitHub didn't answer. */
export type InspectGet = (service: Service, team: string, path: string) => Promise<GitHubAnswer | undefined>;

/**
 * A repo's inspect, `local` its checkout's own facts when there is one; `no_access` when GitHub shows no such repo to
 * the App, `unreached` where the App isn't on its account, `gh` where the computer's own login doesn't see it either.
 */
export type InspectRepo = (service: Service, team: string, repo: string, local: RepoFacts | undefined) => Promise<ProjectInspect | { kind: "no_access"; unreached?: true; gh?: true }>;

/**
 * What the GitHub seam asks the github area: whether the team has an App, GitHub as the App for one repository, and
 * the App's installations read again now (an install made a moment ago is in the reach read minutes before).
 */
export type AppReach = {
  hasApp(service: Service, team: string): Promise<boolean>;
  /** Throws `NoLogin` where the computer's own login is what's missing. */
  forRepo(service: Service, team: string, repo: string): Promise<At | undefined>;
  reread(service: Service, team: string): Promise<void>;
  /** The repositories the team's installations reach (the onboarding's picker's list); undefined: none installed. */
  repos(service: Service, team: string): Promise<{ repos: TeamRepo[]; truncated: boolean } | undefined>;
};

/**
 * The team's own GitHub App (the github area): a read of `repos/{owner}/{name}…`, with an installation token for that
 * repository where the App reaches it. A team with no App reads nothing, as a hub whose gh isn't logged in. Where the
 * App doesn't reach the repository (not installed there, a reach read up to minutes ago, or GitHub not answering the
 * token's mint), the read goes without a token: a public repository is read, and only GitHub's own 404 says it can't
 * be seen. GitHub not answering is a read that didn't happen.
 */
export const appGet =
  (deps: Pick<Deps, "endpoints" | "sleep" | "login">, reach: AppReach): InspectGet =>
  async (service, team, path) => {
    const repo = /^repos\/([^/]+\/[^/]+)/u.exec(path)?.[1];
    if (!repo || !isGitHubRepo(repo)) return undefined;
    const app = await reach.hasApp(service, team);
    if (!app && !deps.login) return undefined;
    const reached = () =>
      reach.forRepo(service, team, repo).catch((error: unknown) => {
        if (error instanceof NoLogin) return error;
        throw error;
      });
    const unread = (why: NoLogin): GitHubAnswer => ({ ok: false, status: 401, message: why.message, noLogin: true });
    let found = await reached();
    if (!app && found instanceof NoLogin) return unread(found);
    if (!found && !app) return undefined;
    // Not reached by the App, whatever the login reads: it may have been installed there since its installations were last read.
    if (app && (!found || found instanceof NoLogin || found.byLogin)) {
      await reach.reread(service, team);
      found = await reached();
    }
    const as = found instanceof NoLogin ? undefined : found;
    const github = as?.github ?? new Github(deps.endpoints, { clock: service.clock, team, ...(deps.sleep ? { sleep: deps.sleep } : {}) });
    try {
      const got = await github.send("GET", `${deps.endpoints.api}/${path}`, as ? { auth: as.auth } : {});
      if (got.status >= 200 && got.status < 300) return { ok: true, value: got.body };
      const said = (got.body as { message?: unknown } | null)?.message;
      return { ok: false, status: got.status, message: typeof said === "string" && said !== "" ? said : `HTTP ${got.status}`, ...(as ? {} : { unreached: true as const }), ...(as?.byLogin ? { gh: true as const } : {}) };
    } catch (error) {
      if (error instanceof NoLogin) return unread(error);
      if (error instanceof GithubError) throw new GitHubUnread(error.message);
      throw error;
    }
  };

/** What a team with no GitHub App reads of GitHub: nothing, as a hub whose gh isn't logged in. */
const NO_APP = "GitHub isn't connected to this workspace: connect its GitHub App to read CI and merge rules";

/** GitHub's view of a repo over `get`. `no_access` only when GitHub answers that the App can't see it. */
export const inspectWith =
  (get: InspectGet): InspectRepo =>
  async (service, team, r, local) => {
    const answers: GitHubAnswers = noAnswers();
    const notes: string[] = [];
    let ghOk = true;
    type Read = { ok: true; value: unknown } | { ok: false; why: string } | undefined;
    const read = async (path: string): Promise<Read> => {
      try {
        const got = await get(service, team, path);
        if (got === undefined) return undefined;
        return got.ok ? got : { ok: false, why: got.noLogin ? got.message : `HTTP ${got.status}: ${got.message}` };
      } catch (e) {
        if (!(e instanceof GitHubUnread)) throw e;
        return { ok: false, why: e.message };
      }
    };
    let first: GitHubAnswer | undefined;
    try {
      first = await get(service, team, `repos/${r}`);
    } catch (e) {
      if (!(e instanceof GitHubUnread)) throw e;
      answers.unread.push(`${r} (${e.message})`);
      first = { ok: false, status: 0, message: "" };
    }
    if (first === undefined || (!first.ok && first.noLogin)) {
      ghOk = false;
      notes.push(first?.message ?? NO_APP);
    } else if (first.ok) answers.repo = first.value;
    else if (first.status === 404) return { kind: "no_access", ...(first.unreached ? { unreached: true as const } : {}), ...(first.gh ? { gh: true as const } : {}) };
    else if (first.status !== 0) answers.unread.push(`${r} (HTTP ${first.status}: ${first.message})`);
    if (answers.repo !== undefined) {
      const v = answers.repo as { default_branch?: unknown } | null;
      const branch = typeof v?.default_branch === "string" ? v.default_branch : "main";
      const [b, rules, sets, wf] = await Promise.all([
        read(`repos/${r}/branches/${branch}`),
        read(`repos/${r}/rules/branches/${branch}`),
        read(`repos/${r}/rulesets`),
        read(`repos/${r}/actions/workflows`),
      ]);
      const take = (what: string, got: Read) => {
        if (got?.ok) return got.value;
        answers.unread.push(`${what} (${got ? got.why : NO_APP})`);
        return undefined;
      };
      // A private repo on a free plan has no rules or rulesets at all: GitHub says so with a 403 ("Upgrade to GitHub
      // Pro or make this repository public…"), which is none, never unread (the hub reads it the same way). Any other
      // refusal is still unread.
      const freePlan = (got: Read) => got !== undefined && !got.ok && /^HTTP 403: .*(upgrade to github pro|make this repository public)/i.test(got.why);
      answers.branch = take("branch protection", b);
      answers.rules = freePlan(rules) ? [] : take("branch rules", rules);
      answers.workflows = take("workflows", wf);
      // Without ruleset names the rules still apply; they show as "ruleset <id>".
      if (sets?.ok) answers.rulesets = sets.value;
      else if (freePlan(sets)) answers.rulesets = [];
    }
    return build(r, answers, local, notes, ghOk);
  };
