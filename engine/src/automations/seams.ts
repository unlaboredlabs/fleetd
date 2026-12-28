// What automations and push need of other areas, each behind the smallest function that does it, so a test hands in
// its own:
//
// - orders (src/orders/workstreams.ts): `intake` and `workstreamGet`; its `onOrderEnded` runs `orderEnded` (area.ts).
// - leads (src/leads/area.ts): `autoStart`, which starts the project's lead with the order a run opened.
// - vault (src/vault/team_keys.ts): `openBox` for a relay key an app sealed to the team's box key, `seal` and `open`
//   for keeping it at rest.
// - chat (src/chat/area.ts): the lead's final message too big for its event, an open request; the badge counts its
//   unread chats and those with a card for the person (./push.ts).
// - memory (src/artifacts/refresh.ts): the nightly refresh row automation_list shows.
// - git hosts and sessions, for watchers (./watchers.ts): reads as the team's App of the bot's repo, a session's
//   launch, its last answer and what it cost, and a direct look with no computer (`directLookAsk`).
//
// Not here: the approval card that lets a person confirm an automation (`automation_confirm` in the project's chat) marks
// it through `confirm` (./automations.ts) once approvals call it; and a run closing itself at its lead's turn end
// once nothing of it is in flight (in every project) waits for the leads area's turn-end hook.
//
// A test hands its own to `automationsArea`; nothing here is kept between calls.
import type { ChatMessage, HumanRequest, MemoryRefreshJob, PersonId, ProjectRef, Workstream } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import { isConnectionModel } from "fleetd/shared/connections";
import type { Service, Tx } from "../area.ts";
import { refreshJob } from "../artifacts/refresh.ts";
import { isPublic, WATCH_READS, type WatchReads } from "../github/watch_reads.ts";
import { byHost } from "../hosts/index.ts";
import { OTHER_WATCH } from "../hosts/reads.ts";
import { executors } from "../tasks/executor/index.ts";
import { launch } from "../tasks/executor/sessions.ts";
import { thread as storedThread } from "../tasks/executor/store.ts";
import { messageAt, openRequest } from "../chat/area.ts";
// From start.ts, not the leads area's index: that one loads its call dispatch, which imports this area's calls.
import { autoStart } from "../leads/start.ts";
import { intake, workstreamGet } from "../orders/workstreams.ts";
import { open, openBox, seal } from "../vault/team_keys.ts";
import { directLook } from "../plugs/train.ts";
import { DEFAULT_RELAY } from "./hub.ts";
import { legacyBadge } from "./push.ts";
import type { WatchPorts } from "./watchers.ts";

/** The vault's: the team is the transaction's. */
export type At = { readonly tx: Tx; readonly service: Service };

export type IntakeInput = { projectRef: ProjectRef; text: string; clientRequestId: string; startedBy?: import("fleetd/contracts").PersonRef; fromMail?: true; automationRevision: string; channel: "automation"; by: string };

export type Seams = {
  /** Opens an order in the caller's transaction; idempotent per project and clientRequestId; throws the hub's refusal. */
  intake(tx: Tx, clock: Clock, input: IntakeInput): Promise<{ workstreamId: string }>;
  workstreamGet(tx: Tx, workstreamId: string): Promise<Workstream | undefined>;
  /** After the run's transaction, with none held: the project's lead gets its order (the hub's `leads(hub).autoStart`). */
  autoStart(service: Service, team: string, projectRef: ProjectRef, workstreamId: string): Promise<{ kind: "running" | "started" } | { kind: "held"; message: string }>;
  /** A libsodium sealed box an app made to the team's box public key, opened; undefined when it isn't one. */
  openBox(at: At, sealed: Uint8Array): Promise<Uint8Array | undefined>;
  /** A secret kept at rest under the team's key, and opened again (undefined: not this team's). */
  seal(at: At, plain: Uint8Array): Promise<Uint8Array>;
  open(at: At, sealed: Uint8Array): Promise<Uint8Array | undefined>;
  projectTitle(tx: Tx, ref: ProjectRef): Promise<string | undefined>;
  chatMessageAt(tx: Tx, ref: ProjectRef, seq: number): Promise<ChatMessage | undefined>;
  openRequest(tx: Tx, requestId: string): Promise<HumanRequest | undefined>;
  /** The badge for an older app that has no shared read marks. */
  badge(tx: Tx, clock: Clock, person: PersonId): Promise<number>;
  memoryRefresh(tx: Tx, clock: Clock, ref: ProjectRef): Promise<MemoryRefreshJob | undefined>;
  /** Where pushes go while a team set no relay: DEFAULT_RELAY; a stand-in in tests. */
  readonly defaultRelay: string;
  /** The zone an automation runs in when neither its person nor `policy.tz` names one: the hub uses its machine's. Quiet
   * hours have none: a team with no `policy.tz` gets none. */
  readonly fallbackZone: () => string;
  readonly watch: WatchPorts;
};

/** A repo's CI and deployments read from the host it is on, GitHub's as `github` reads them; what only GitHub has stays its own. */
export const onAnyHost = (github: WatchReads): WatchReads => ({
  ...github,
  ...byHost<typeof OTHER_WATCH>({ baseState: github.baseState, hasDeployments: github.hasDeployments, deployments: github.deployments }, OTHER_WATCH),
});

/** What the service runs with today. */
export const seams: Seams = {
  intake: (tx, clock, input) => intake(tx, clock, input),
  workstreamGet: (tx, workstreamId) => workstreamGet(tx, workstreamId),
  autoStart: (service, team, projectRef, workstreamId) => autoStart(service, team, projectRef, undefined, false, { kind: "order", workstreamId }),
  openBox: (at, sealed) => openBox(at, sealed),
  seal: (at, plain) => seal(at, plain),
  open: (at, sealed) => open(at, sealed),
  async projectTitle(tx, ref) {
    const [row] = await tx<{ title: string | null }[]>`select data ->> 'title' as title from projects where machine_id = ${ref.machineId} and project_id = ${ref.projectId}`;
    return row?.title ?? undefined;
  },
  chatMessageAt: (tx, ref, seq) => messageAt(tx, ref, seq),
  openRequest: (tx, requestId) => openRequest(tx, requestId),
  badge: (tx, clock, person) => legacyBadge(tx, clock, person),
  memoryRefresh: (tx, clock, ref) => refreshJob(tx, clock, ref),
  defaultRelay: DEFAULT_RELAY,
  fallbackZone: () => "UTC",
  watch: {
    ...onAnyHost(WATCH_READS),
    public: isPublic,
    direct: (service, team, ask) => directLook(service, team, ask),
    launch: async (service, team, machineId, input, options) => (await launch(service, team, machineId, input, options)).threadId,
    text: (service, team, thread) => executors(service).views.latestText(team, thread),
    async cost(service, team, thread) {
      const runs = await executors(service).views.runs(team, thread);
      const costs = runs.map((r) => r.usage?.costUsd).filter((c): c is number => typeof c === "number");
      if (costs.length > 0) return costs.reduce((a, b) => a + b, 0);
      if (runs.some((r) => isConnectionModel((r as { model?: string }).model))) return "none";
      const model = service.db ? (await service.db.transaction(team, (tx) => storedThread(tx, thread)))?.thread.model : undefined;
      return isConnectionModel(model) ? "none" : undefined;
    },
  },
};

/** A global decision's value: what the hub's `decisions(hub).globalValue` reads. */
export async function globalValue(tx: Tx, key: string): Promise<string | undefined> {
  const [row] = await tx<{ value: string | null }[]>`
    select data ->> 'value' as value from decisions where key = ${key} and scope_kind = 'global' and state = 'active' order by n desc limit 1`;
  return row?.value ?? undefined;
}
