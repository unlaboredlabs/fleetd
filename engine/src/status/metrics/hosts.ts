// What the host sweep reads outside the database: a repo on GitHub, and a project's checkout on its machine.
//
// - GitHub is the hub's own reader (fleetd/hub/metrics/github `GitHubSource`: its queries, pages, bounds and words),
//   whose `gh api` calls are answered here over HTTP by the github area's client as the team's GitHub App on the
//   repo (src/github/metrics_reads.ts, through `forRepo`), at the GitHub the service is configured with. The hub reads as the person
//   signed in to its `gh`; an App has no person, so `gh api user` is never asked (./sweep.ts reads the people's
//   connected logins instead).
// - A machine is asked over the link (src/link/), to whichever instance holds its socket, with no transaction open.
//
// `HOSTS` is the service's; a test puts its own in `sweeps(service).hosts`.
import type { GhRunner } from "fleetd/hub/metrics/github";
import { NodeCommandError } from "fleetd/hub/link/commands";
import type { SessionCall, SessionOutput, SessionResult } from "fleetd/shared/sessions";
import type { Service } from "../../area.ts";
import { forRepo } from "../../github/index.ts";
import { httpGh } from "../../github/metrics_reads.ts";
import { links, machineLink } from "../../link/area.ts";

export type Hosts = {
  /** GitHub for `repo` (`owner/name`) as the team's App; undefined when the team has none, or it isn't installed there. */
  github(service: Service, team: string, repo: string): Promise<GhRunner | undefined>;
  /** Whether the machine's node is linked and has `cap`. */
  can(service: Service, team: string, machineId: string, cap: string): Promise<boolean>;
  /** One session call to the machine's node, waited for at most `waitSec`: its output, or why not (thrown). */
  read(service: Service, team: string, machineId: string, call: SessionCall, waitSec: number): Promise<SessionOutput>;
};

export const HOSTS: Hosts = {
  async github(service, team, repo) {
    const found = await forRepo(service, team, repo);
    return found ? httpGh(found) : undefined;
  },
  async can(service, team, machineId, cap) {
    const link = await service.db.transaction(team, (tx) => machineLink(tx, machineId));
    return link?.linked === true && link.capabilities.includes(cap);
  },
  async read(service, team, machineId, call, waitSec) {
    let reply: { result?: SessionResult };
    try {
      reply = (await links(service).request(team, machineId, { t: "session_call", id: "", call } as never, { waitSec })) as { result?: SessionResult };
    } catch (e) {
      if (e instanceof NodeCommandError && e.reason === "offline") throw new Error(`machine ${machineId} has no live node link`);
      throw new Error(`the node on ${machineId} refused or failed the read request: ${e instanceof Error ? e.message : String(e)}`);
    }
    const result = reply.result;
    if (result && "ok" in result) return result.ok;
    throw new Error(`the node on ${machineId} refused or failed the read request: ${(result && "err" in result && result.err.message) || "no reason given"}`);
  },
};
