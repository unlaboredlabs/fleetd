// A repo's git host as the CI waits, a writer's PR lookup and the landings read it (../github/reads.ts names what they
// ask), for the hosts beside GitHub: the team's own client there answers, and a failure is told as GitHub's are, so one
// reader handles both: refused with the host's status, unanswered, or out of calls until a time.
import { GhError } from "fleetd/hub/train/host_types";
import type { Service } from "../area.ts";
import { GithubError } from "../github/index.ts";
import type { HostReads } from "../github/reads.ts";
import type { WatchReads } from "../github/watch_reads.ts";
import { hostClient } from "./index.ts";

/** What the client answers as it stands. */
const SAME = ["workflowRun", "runJobs", "pull", "shaRuns", "allCheckRuns", "pullsFor", "mergedPulls", "mergedPullsOf"] as const satisfies readonly (keyof HostReads)[];

const told = (error: unknown): unknown =>
  error instanceof GhError ? new GithubError(error.message, error.kind === "unavailable" ? undefined : error.answer?.status, undefined, error.resetMs) : error;

/** The reads of `repo`'s host through the team's client; refused in plain words when the team hasn't connected it. */
export async function otherReads(service: Service, team: string, repo: string): Promise<HostReads> {
  const client = await hostClient(service, team, repo);
  const ask = async <T>(answer: Promise<T>): Promise<T> => {
    try {
      return await answer;
    } catch (error) {
      throw told(error);
    }
  };
  const same = Object.fromEntries(
    SAME.map((name) => [name, (...args: unknown[]) => ask((client[name] as (...args: unknown[]) => Promise<unknown>).apply(client, args))]),
  ) as Pick<HostReads, (typeof SAME)[number]>;
  return { ...same, openPulls: async (r) => (await ask(client.openPulls(r))).map((p) => ({ ...p, state: "open" })) };
}

/** What a watcher reads of a repo's CI and deployments (../github/watch_reads.ts), through the team's client there. */
export const OTHER_WATCH: Pick<WatchReads, "baseState" | "hasDeployments" | "deployments"> = {
  baseState: async (service, team, repo, base) => (await hostClient(service, team, repo)).baseState(repo, base),
  hasDeployments: async (service, team, repo) => (await hostClient(service, team, repo)).hasDeployments(repo),
  deployments: async (service, team, repo) => (await hostClient(service, team, repo)).deployments(repo),
};
