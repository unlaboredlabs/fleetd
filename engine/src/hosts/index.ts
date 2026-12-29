// The git hosts beside GitHub: fleetd's own clients for GitCafe and Origin (fleetd/hosts), opened for one team. What
// the hosts answer, and how they are asked, is all in those clients; here is only whose credentials a call is made with.
//
// A team connects an account through fleetd's own app on the host (./install.ts), and every call is made with a token
// of that installation (./tokens.ts): `ACCESS` opens nothing for a team that hasn't, and a repo of such a host is then
// refused in plain words. A test may put a stand-in in `access(service)`.
import type { gitcafe } from "fleetd/hosts/gitcafe";
import type { origin } from "fleetd/hosts/origin";
import { ToolError } from "fleetd/shared/errors";
import { type HostId, HOSTS, hostOf } from "fleetd/shared/git_host";
import { perInstance, type Service } from "../area.ts";
import { hosts } from "./deps.ts";
import { type GitReach, gitToken, open } from "./tokens.ts";

export type { GitReach };

/** What either client answers: the train's reads and writes (`HostApi`), the pull request pages and the metrics. */
export type HostClient = ReturnType<typeof gitcafe> | ReturnType<typeof origin>;
export type OtherHostId = Exclude<HostId, "github">;

export type HostAccess = {
  /**
   * The client for `host` with the team's own credentials there, for `repo` when it is about one; undefined when the
   * team hasn't connected it. `background`: for reads that can wait for a later round, as `reach.background` below.
   */
  open(service: Service, team: string, host: OtherHostId, repo?: string, background?: boolean): Promise<HostClient | undefined>;
  /**
   * A token for git's own fetches and pushes of `repo`, sealed to the machine they run on: it goes with the train's
   * `commit_diff` and `cmd_check` calls, with a clone, and to a lead's box. Absent, git there uses what its checkout
   * has. `reach.read`: contents read alone, for a call that only reads; `reach.background`: one that can wait for a
   * later round, which it throws for once such reads have had their share of the host's tokens an hour; `reach.also`: other
   * repos of the same account it reaches too (a lead's box, which holds one token for its bot's repos). Undefined when the team isn't connected,
   * the installation doesn't reach `repo` or the machine has no key; it throws only when the host doesn't answer.
   */
  gitToken?(service: Service, team: string, repo: string, machineId: string, reach?: GitReach): Promise<string | undefined>;
};

const ACCESS: HostAccess = { open, gitToken };
/** With neither host's app in the service's configuration: nothing opens and no token is offered, so git goes on as it did. */
const NONE: HostAccess = { open: async () => undefined };
/** This instance's own. */
export const access = perInstance<{ hosts: HostAccess }>((service) => {
  let standIn: HostAccess | undefined;
  return {
    get hosts() {
      return standIn ?? (Object.keys(hosts(service).deps.apps).length > 0 ? ACCESS : NONE);
    },
    set hosts(to: HostAccess) {
      standIn = to;
    },
  };
});

/** Whether `repo` is on GitHub, whose own readers answer for it. */
export const onGithub = (repo: string): boolean => hostOf(repo).id === "github";

/** The client for `repo`'s host, for a repo that isn't on GitHub; refused in plain words when the team hasn't connected it. */
export async function hostClient(service: Service, team: string, repo: string): Promise<HostClient> {
  const { id, name } = hostOf(repo);
  const client = id === "github" ? undefined : await access(service).hosts.open(service, team, id, repo);
  if (!client) throw new ToolError("invalid", `fleetd isn't connected to ${name}, so it can't reach ${repo}`, "Use a repo on GitHub");
  return client;
}

/** Whether the train can ask `repo`'s host for the team: always on GitHub, whose own app says what it can't reach. */
export const connected = async (service: Service, team: string, repo: string): Promise<boolean> => {
  const { id } = hostOf(repo);
  return id === "github" || (await access(service).hosts.open(service, team, id, repo)) !== undefined;
};

/** The hosts beside GitHub the team has connected, each with its client. */
export async function connectedHosts(service: Service, team: string): Promise<{ id: OtherHostId; name: string; client: HostClient }[]> {
  const out: { id: OtherHostId; name: string; client: HostClient }[] = [];
  for (const { id, name } of Object.values(HOSTS)) {
    if (id === "github") continue;
    const client = await access(service).hosts.open(service, team, id);
    if (client) out.push({ id, name, client });
  }
  return out;
}

/**
 * `github` for a repo on GitHub, `other` for any other: the same methods, each taking `(service, team, repo, …)`. The one
 * place that picks between them, so nothing asked of one host is ever answered by another's.
 */
export function byHost<T extends object>(github: T, other: T): T {
  const out: Record<string, unknown> = {};
  for (const name of new Set([...Object.keys(github), ...Object.keys(other)])) {
    out[name] = (service: Service, team: string, repo: string, ...args: unknown[]) => {
      const on = (onGithub(repo) ? github : other) as Record<string, ((...all: unknown[]) => unknown) | undefined>;
      return on[name]?.(service, team, repo, ...args);
    };
  }
  return out as T;
}
