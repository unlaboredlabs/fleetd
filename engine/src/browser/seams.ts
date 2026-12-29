// What this area asks of other areas, held per instance so a test can stand in for them: the machine link (src/link:
// `links(service).send` and `.request` to a machine wherever its link is, and `machineLink` for its link and what its
// node can do), a task's end (src/tasks `tasksEnded`) and a PR's build (the team's GitHub App, ./builds.ts).
import type { ProjectRef, ScreenPr, SessionKind } from "fleetd/contracts";
import type { Build, Found } from "fleetd/hub/machine_roles/device_steps";
import type { HubFrame, RequestTag } from "fleetd/shared/node_link";
import { perInstance, type Service, type Tx } from "../area.ts";
import { links, machineLink } from "../link/area.ts";
import { githubBuilds } from "./builds.ts";
import { tasksEnded } from "../tasks/tasks.ts";

/** A team's machines as the link has them, from whichever instance holds each link. */
export type Machines = {
  /**
   * Sends one frame to the machine's node; false when it isn't linked anywhere. A caller inside a transaction hands
   * it over: the link reads where the machine is in it, rather than taking a second connection from the pool.
   */
  send(team: string, machineId: string, frame: HubFrame, tx?: Tx): Promise<boolean>;
  /**
   * Sends a request to the machine's node and resolves with its reply frame, waiting at most `waitMs`; rejects with
   * the link's NodeCommandError (offline, lost, no reply). It holds no transaction meanwhile.
   */
  request(team: string, machineId: string, frame: HubFrame<RequestTag>, waitMs: number): Promise<Record<string, unknown>>;
  /** The machine's current link, when it is linked: its number and what its node can do. */
  link(tx: Tx, machineId: string): Promise<{ linkId: number; capabilities: readonly string[] } | undefined>;
};

/** A PR's CI build for a person's screen: the GitHub area's App reads the PR's runs and downloads the artifact. */
export type Builds = {
  /** The newest of the PR head's CI runs with a build for `kind`; refused when the PR isn't one of the project's repos'. */
  find(team: string, r: ProjectRef, pr: ScreenPr, kind: SessionKind): Promise<Found>;
  /** The build file itself (at most FILE_MAX). */
  fetch(team: string, r: ProjectRef, pr: ScreenPr, kind: SessionKind, found: Found): Promise<Build>;
};

export type Seams = {
  machines: Machines;
  builds: Builds;
  /** Of `taskIds`, those cancelled, or done or failed before `beforeMs` (the hub's `taskEnded`). */
  tasksEnded(tx: Tx, taskIds: readonly string[], beforeMs: number): Promise<Set<string>>;
};

/** This instance's: the link's and the tasks area's own; a test sets its own before it calls in. */
export const seams = perInstance(
  (service: Service): Seams => ({
    machines: {
      // The link rejects a frame for a machine linked nowhere, or whose link dropped while it went.
      send: (team, machineId, frame, tx) =>
        links(service)
          .send(team, machineId, frame, tx ? { tx } : {})
          .then(
            () => true,
            () => false,
          ),
      request: async (team, machineId, frame, waitMs) =>
        (await links(service).request(team, machineId, frame, { waitSec: Math.ceil(waitMs / 1000) })) as unknown as Record<string, unknown>,
      async link(tx, machineId) {
        const found = await machineLink(tx, machineId);
        return found?.linked ? { linkId: found.linkId, capabilities: found.capabilities } : undefined;
      },
    },
    tasksEnded,
    builds: githubBuilds(service),
  }),
);
