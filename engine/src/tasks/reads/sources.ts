// What the reads take from other areas (the hub's executor hooks and the stores its executor tools read): projects,
// a project's lead and its profiles, the slot board, the chat's state and the notify policy. Each is a function of
// the area that keeps it:
//
// - `projects`, `project`: the projects area's `projectsList` and `projectGet`.
// - `profiles`: the projects area's `profiles.allowed`, its default profiles made first as its own reads make them.
// - `slots`: the tasks area's slot board as SlotState (src/tasks/slots.ts).
// - `notify`: the hub's quiet hours over the team's global decisions (./notify.ts).
// - `lead`: the leads area's `leadWithThread`.
// - `leadProfile`, `defaultProfile`, `live`, `changes`: what the orders board reads (src/orders/sources.ts), so both follow the leads
//   and train areas.
//
// SOURCES is what the service runs on; a test passes its own.
import type { Change, Lead, LiveLane, NotifyPolicy, ProjectRef, ProjectSummary, SlotState, ThreadRef } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import type { Service, Tx } from "../../area.ts";
import { ports } from "../../chat/ports.ts";
import { leadWithThread } from "../../leads/leads.ts";
import { type ProfileRuns, SOURCES as ORDERS } from "../../orders/sources.ts";
import { profiles, seed } from "../../projects/profiles.ts";
import { type ProjectsQuery, projectGet, projectsList } from "../../projects/store.ts";
import { slotState } from "../slots.ts";
import { notifyPolicy } from "./notify.ts";

export type Sources = {
  /** Every project, newest activity first; `shown` leaves out a checkout another project holds as a repo. Projects. */
  projects(tx: Tx, q: ProjectsQuery): Promise<ProjectSummary[]>;
  /** One project, a held checkout too. Projects. */
  project(tx: Tx, r: ProjectRef): Promise<ProjectSummary | undefined>;
  /** The profiles the project's agents may run on, the default first. Projects. */
  profiles(tx: Tx, clock: Clock, r: ProjectRef): Promise<string[] | undefined>;
  /** The team's slot board. Tasks (slots). */
  slots(tx: Tx, clock: Clock): Promise<SlotState | undefined>;
  /** When to notify the human. */
  notify(tx: Tx, clock: Clock): Promise<NotifyPolicy | undefined>;
  /** Whether the project's lead works now, as its chat shows it. Chat (its leads port). */
  leadWorking(service: Service, tx: Tx, r: ProjectRef): Promise<boolean>;
  /** Which of `refs` have a lead working now, in one statement: by `machineId/projectId`. */
  leadsWorking?(service: Service, tx: Tx, refs: readonly ProjectRef[]): Promise<Set<string>>;
  /** The project's lead, with its state, and its thread on the machine it runs on (its bot's unless it moved). Leads. */
  lead(service: Service, tx: Tx, r: ProjectRef): Promise<{ lead: Lead; thread: ThreadRef } | undefined>;
  /** The profile the lead's session started on: the team's default for one started before fleetd kept it. Leads, projects. */
  leadProfile(tx: Tx, r: ProjectRef): Promise<string | undefined>;
  /** The team's default profile's name: what a task with no profile of its own runs on. Projects. */
  defaultProfile(tx: Tx): Promise<string | undefined>;
  /** The model each profile runs, and whether in its fast mode, read once a list. Projects. */
  profileRuns(tx: Tx): Promise<ProfileRuns>;
  /** A lane's live parts (activity, tokens, spark). */
  live(tx: Tx, r: ThreadRef): Promise<Pick<LiveLane, "activity" | "tokens" | "spark"> | undefined>;
  /** The train's changes of the project, newest first. Train. */
  changes(tx: Tx, r: ProjectRef, limit: number): Promise<Change[]>;
};

export const SOURCES: Sources = {
  projects: projectsList,
  project: projectGet,
  profiles: async (tx, clock, r) => {
    await seed(tx, clock);
    return (await profiles.list(tx)).map((p) => p.name);
  },
  slots: slotState,
  notify: notifyPolicy,
  leadWorking: (service, tx, r) => ports(service).leads.working(tx, r),
  leadsWorking: async (service, tx, refs) => {
    const leads = ports(service).leads;
    if (leads.workingMany) return await leads.workingMany(tx, refs);
    const flags = await Promise.all(refs.map((r) => leads.working(tx, r)));
    return new Set(refs.filter((_, i) => flags[i]).map((r) => `${r.machineId}/${r.projectId}`));
  },
  lead: (service, tx, r) => leadWithThread(tx, service, r),
  leadProfile: (tx, r) => ORDERS.leadProfile(tx, r),
  defaultProfile: (tx) => ORDERS.defaultProfile(tx),
  profileRuns: (tx) => ORDERS.profileRuns(tx),
  live: (tx, r) => ORDERS.live(tx, r),
  changes: (tx, r, limit) => ORDERS.changes(tx, r, limit),
};
