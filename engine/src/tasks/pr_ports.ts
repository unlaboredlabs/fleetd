// What a writer's PR lookup (./pr.ts) asks of others, as the service has them: the task's thread and checkout on its
// machine (the executor's views, and `cmd_check` over the link, whichever instance holds it), GitHub as the team's own
// App (the github area's `forRepo`: another team's App is never asked), GitCafe and Origin through the team's own client
// there (src/hosts/index.ts), and the train's enqueue. The hub's
// hub/tasks/ports.ts `actionTexts`, `runCommand` with its `origin`, `branchPr` and `prFound`.
import { hostOf, parsePrUrl, parseRepo, prUrl } from "fleetd/shared/git_host";
import type { ProjectRef } from "fleetd/contracts";
import { type BranchPrError, githubRepo, hostError, openElseMerged, ORIGIN_TIMEOUT_SEC, shortRemote, writersBranch } from "fleetd/hub/tasks/pr";
import { ToolError } from "fleetd/shared/errors";
import type { CmdResult } from "fleetd/shared/node_link";
import type { Service } from "../area.ts";
import { type Auth, forRepo, type Github, GithubError, NoLogin, rateLimitedUntil, reaches, unanswered } from "../github/index.ts";
import { connected, onGithub } from "../hosts/index.ts";
import { otherReads } from "../hosts/reads.ts";
import { type HostReads, type PullNow, readsOf, UnexpectedAnswer } from "../github/reads.ts";
import { links } from "../link/links.ts";
import { AlreadyMerged, enqueue, type TrainDeps } from "../train/changes.ts";
import { from as changesFrom } from "../train/own.ts";
import { TRAIN } from "../train/deps.ts";
import { executors } from "./executor/index.ts";
import type { PrPorts, UnreadHost } from "./pr.ts";

/**
 * The writer's newest open, non-draft PR in `repo` from another of its branches (`writersBranch`), not a fork's: a
 * resumed writer's second PR, once the one of its own branch merged. `open` as GitHub lists it, newest first.
 */
export function writersOpenPr(repo: string, taskId: string, branch: string, open: readonly Pick<PullNow, "number" | "draft" | "head">[]): string | undefined {
  const pull = open.find(
    (p) => p.draft !== true && p.head.ref !== branch && writersBranch(taskId, branch, p.head.ref) && p.head.repo?.full_name.toLowerCase() === repo.toLowerCase(),
  );
  return pull ? prUrl(repo, pull.number) : undefined;
}

/** GitHub for `repo` as the team's App; undefined when the team has none, or it isn't installed there. */
export type Open = (service: Service, team: string, repo: string) => Promise<{ github: Github; auth: Auth } | undefined>;

/** The ports on the service's own: `open` and `train` stand in for GitHub and the train in tests. */
export function prPorts(open: Open = (service, team, repo) => forRepo(service, team, repo), train: TrainDeps = TRAIN): PrPorts {
  /**
   * GitHub for `repo` as the team's App; undefined when the team has no App or none of its installations reaches the
   * repo, as its installations were last read. One that reaches it whose token couldn't be had now (GitHub down while
   * it is minted, a read that failed) throws, so the caller tries again: no answer is not a refusal.
   */
  const app = async (service: Service, team: string, repo: string) => {
    const at = await open(service, team, repo);
    if (at) return at;
    if (await service.db.transaction(team, (tx) => reaches(tx, repo))) throw new Error(`no token of the team's GitHub App for ${repo} now`);
    return undefined;
  };
  return {
    async actionTexts(service, team, thread, limit) {
      return (await executors(service).views.actions(team, thread, limit, false)).map((a) => [a.summary, a.outputTail]);
    },
    async origin(service, team, machineId, cwd) {
      const frame = { t: "cmd_check", id: "", cwd, argv: ["git", "remote", "get-url", "origin"], timeoutSec: ORIGIN_TIMEOUT_SEC };
      const out = (await links(service).request(team, machineId, frame as never)) as unknown as CmdResult;
      const url = out.outputTail.trim();
      return out.exitCode === 0 && url !== "" ? shortRemote(url) : null;
    },
    async branchPr(service, team, remote, branch, taskId, confirmed) {
      const named = parseRepo(remote);
      const other = named !== undefined && !onGithub(named);
      const repo = other ? named : githubRepo(remote);
      // A host the team hasn't connected has no reader either.
      if (repo === undefined || (other && !(await connected(service, team, repo)))) throw { kind: "no_reader" } satisfies BranchPrError;
      // A linked GitHub draft has a second URL but the writer's work is still the original change.
      const direct = await service.db.transaction(team, async tx => {
        const [row] = await tx<{ number: string }[]>`select number from own_changes where repo = ${repo.toLowerCase()} and task_id = ${taskId}
          and closed_ms is null order by (branch = ${branch}) desc, number desc limit 1`;
        return row && Number(row.number);
      });
      if (direct) return prUrl(repo, direct);
      const list = async (ask: (host: Pick<HostReads, "pullsFor" | "openPulls">) => Promise<PullNow[]>): Promise<PullNow[]> => {
        try {
          if (other) return await ask(await otherReads(service, team, repo));
          const at = await app(service, team, repo);
          // The hub's `gh` not logged in: asking again won't change it, and the lead is told why.
          if (!at) throw { kind: "refused", why: `the workspace's GitHub App isn't installed on ${repo}` } satisfies BranchPrError;
          return await ask(readsOf(at));
        } catch (error) {
          if ((error as BranchPrError).kind === "refused") throw error;
          if (error instanceof NoLogin) throw { kind: "refused", why: error.gh === "missing" ? "gh not installed" : "gh not logged in" } satisfies BranchPrError;
          const why = error instanceof Error ? error.message : String(error);
          if (error instanceof UnexpectedAnswer) throw { kind: "unread", why } satisfies BranchPrError;
          console.warn(`tasks: branch PR not read (${remote} ${branch}): ${why}`);
          // The host's rate limit: the lookup waits until it lifts, as no failed try.
          const retryAtMs = rateLimitedUntil(error);
          if (retryAtMs !== undefined) throw { kind: "unread", why, retryAtMs } satisfies UnreadHost;
          if (error instanceof GithubError && !unanswered(error) && error.status !== undefined) throw hostError(error.status, why, hostOf(repo).name);
          throw { kind: "unread", why } satisfies BranchPrError;
        }
      };
      const own = await list((host) => host.pullsFor(repo, branch, "all"));
      if (own.some((p) => p.state === "open")) return openElseMerged(repo, own);
      const landed = await service.db.transaction(team, async tx => (await changesFrom(tx, repo, branch)).find(c => c.taskId === taskId && c.landedSha));
      const merged = landed ? prUrl(repo, landed.number) : openElseMerged(repo, own);
      confirmed?.(merged);
      // None open on its branch: a resumed writer's newer PR from another of its branches, before the merged one.
      // That read refused leaves the branch's own answer, as before; one GitHub can't answer now throws, and the lookup
      // (./pr.ts) is tried again, never with a link in the report instead.
      const open = await list((host) => host.openPulls(repo)).catch((error: BranchPrError) => {
        if (error.kind === "refused") return [];
        throw error;
      });
      return writersOpenPr(repo, taskId, branch, open) ?? merged;
    },
    async enqueue(service: Service, team: string, projectRef: ProjectRef, taskId: string, prUrl: string) {
      // The train reads the PR as the team's App, and takes no token for a refusal: one it can't have now is tried
      // again here. One the App doesn't reach the train refuses itself, and with no login of the computer's it says
      // what to run.
      const repo = parsePrUrl(prUrl)?.repo.toLowerCase();
      try {
        // Nothing to tell the lead of a host the team hasn't connected: its repos have no train.
        if (repo !== undefined && !onGithub(repo)) {
          if (!(await connected(service, team, repo))) return undefined;
        } else if (repo !== undefined) {
          await app(service, team, repo).catch((error: unknown) => {
            if (!(error instanceof NoLogin)) throw error;
          });
        }
        await enqueue(train, service, team, projectRef, { taskId, prUrl }, true);
        return undefined;
      } catch (error) {
        if (error instanceof AlreadyMerged) return undefined;
        // GitHub unavailable: nothing is wrong with the PR, and the enqueue is tried again. With no login it would fail
        // each time until a person signs in: the lead hears it now.
        if (error instanceof ToolError && error.code === "failed" && (error as { signedOut?: true }).signedOut !== true) throw error;
        if (error instanceof ToolError) return { message: error.message, ...(error.fix !== undefined ? { fix: error.fix } : {}) };
        throw error;
      }
    },
  };
}
