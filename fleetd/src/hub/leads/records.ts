// Leads, project settings and workstreams as stored (tables `leads`,
// `lead_mcp`, `workstreams`).
import type { Database } from "bun:sqlite";
import type { ProjectRef, Workstream } from "../../shared/contracts.ts";
import { workstreamsList } from "../orders/workstreams.ts";
import type { HubDb } from "../store/db.ts";
import { encodeWorkstream, type NewWorkstream, type StoredLead, threadMachineOf, threadOf, type WorkstreamFilter } from "./stored.ts";

export { encodeWorkstream, isClosed, type NewWorkstream, type StoredLead, threadMachineOf, threadOf, type WorkstreamFilter } from "./stored.ts";

type LeadRow = {
  machine_id: string;
  project_id: string;
  thread_id: string;
  thread_machine: string | null;
  started_at: string;
  last_wake_at: string | null;
  session_generation: number;
  switch_due: number;
};

const leadOf = (row: LeadRow): StoredLead => ({
  projectRef: { machineId: row.machine_id, projectId: row.project_id },
  threadId: row.thread_id,
  ...(row.thread_machine === null ? {} : { threadMachine: row.thread_machine }),
  startedAt: row.started_at,
  ...(row.last_wake_at === null ? {} : { lastWakeAt: row.last_wake_at }),
  sessionGeneration: row.session_generation,
  ...(row.switch_due === 4 ? { removed: true } : {}),
});

export const workstreamNumber = (id: string) => Number.parseInt(id.slice(1), 10) || 0;

export function readWorkstream(c: Database, id: string): Workstream | undefined {
  const row = c.query<{ data: string }, [number]>("SELECT data FROM workstreams WHERE n = ?").get(workstreamNumber(id));
  return row ? (JSON.parse(row.data) as Workstream) : undefined;
}

export class LeadRecords {
  constructor(private readonly db: HubDb) {}

  leadGet(r: ProjectRef): StoredLead | undefined {
    const row = this.db.all<LeadRow>("SELECT * FROM leads WHERE machine_id = ? AND project_id = ?", [r.machineId, r.projectId])[0];
    return row ? leadOf(row) : undefined;
  }

  /** The lead currently running in `threadId` on `machineId`, if any. */
  leadByThread(machineId: string, threadId: string): StoredLead | undefined {
    const row = this.db.conn
      .query<LeadRow, [string, string]>(
        "SELECT * FROM leads WHERE coalesce(thread_machine, machine_id) = ? AND thread_id = ? LIMIT 1",
      )
      .get(machineId, threadId);
    return row ? leadOf(row) : undefined;
  }

  leadPut(lead: StoredLead): void {
    this.db.conn
      .query(
        `INSERT INTO leads (machine_id, project_id, thread_id, thread_machine, started_at, last_wake_at, session_generation)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET thread_id = excluded.thread_id,
           thread_machine = excluded.thread_machine, started_at = excluded.started_at,
           last_wake_at = excluded.last_wake_at, session_generation = excluded.session_generation,
           profile = CASE WHEN leads.thread_id = excluded.thread_id THEN leads.profile END,
           profile_launched = CASE WHEN leads.thread_id = excluded.thread_id THEN leads.profile_launched END,
           switch_due = CASE WHEN leads.thread_id = excluded.thread_id AND coalesce(leads.thread_machine, leads.machine_id) = coalesce(excluded.thread_machine, excluded.machine_id) THEN leads.switch_due ELSE 0 END`,
      )
      .run(
        lead.projectRef.machineId,
        lead.projectRef.projectId,
        lead.threadId,
        lead.threadMachine ?? null,
        lead.startedAt,
        lead.lastWakeAt ?? null,
        lead.sessionGeneration,
      );
  }

  /** Records a displaced lead thread so its machine stops it immediately on reconnect. */
  orphanAdd(machineId: string, threadId: string, bot: ProjectRef, createdMs: number): void {
    this.db.conn
      .query(
        `INSERT OR REPLACE INTO lead_orphans (machine_id, thread_id, bot_machine_id, bot_project_id, created_ms)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(machineId, threadId, bot.machineId, bot.projectId, createdMs);
  }

  /** Displaced lead threads waiting to be stopped on `machineId`. */
  orphansOn(machineId: string): { machineId: string; threadId: string; bot: ProjectRef }[] {
    return this.db
      .all<{ machine_id: string; thread_id: string; bot_machine_id: string; bot_project_id: string }>(
        "SELECT machine_id, thread_id, bot_machine_id, bot_project_id FROM lead_orphans WHERE machine_id = ? ORDER BY created_ms",
        [machineId],
      )
      .map((r) => ({
        machineId: r.machine_id,
        threadId: r.thread_id,
        bot: { machineId: r.bot_machine_id, projectId: r.bot_project_id },
      }));
  }

  orphanDrop(machineId: string, threadId: string): void {
    this.db.conn.query("DELETE FROM lead_orphans WHERE machine_id = ? AND thread_id = ?").run(machineId, threadId);
  }

  /** The profile the project's current lead session started on; undefined for one started before fleetd kept it. */
  leadProfileGet(r: ProjectRef): string | undefined {
    return (
      this.db.all<{ profile: string | null }>("SELECT profile FROM leads WHERE machine_id = ? AND project_id = ?", [r.machineId, r.projectId])[0]
        ?.profile ?? undefined
    );
  }

  /** Keeps the profile the lead session `threadId` started on, and what it was `launched` with, once its row is in. */
  leadProfilePut(r: ProjectRef, threadId: string, profile: string, launched?: string): void {
    this.db.conn
      .query("UPDATE leads SET profile = ?, profile_launched = ? WHERE machine_id = ? AND project_id = ? AND thread_id = ?")
      .run(profile, launched ?? null, r.machineId, r.projectId, threadId);
  }

  /** What the project's current lead session was launched with, as `leadProfilePut` kept it; undefined for one started before. */
  leadLaunchedGet(r: ProjectRef): string | undefined {
    return (
      this.db.all<{ profile_launched: string | null }>("SELECT profile_launched FROM leads WHERE machine_id = ? AND project_id = ?", [
        r.machineId,
        r.projectId,
      ])[0]?.profile_launched ?? undefined
    );
  }

  /** The project's lead's mark: 1 while its profile switch is due, 2 when a person asked it to start again (whatever its
   * profile), 3 while a model change fences the previous session, 4 after machine removal, 0 for none. A new session's row clears it. */
  private switchMark(r: ProjectRef): number {
    return (
      this.db.all<{ switch_due: number }>("SELECT switch_due FROM leads WHERE machine_id = ? AND project_id = ?", [r.machineId, r.projectId])[0]
        ?.switch_due ?? 0
    );
  }

  /** During a model handoff the old session may no longer act, even when its replacement cannot start yet. */
  handingOff(r: ProjectRef): boolean {
    return this.switchMark(r) === 3;
  }

  /** Whether the project's lead needs a new session. */
  leadSwitchDue(r: ProjectRef): boolean {
    const mark = this.switchMark(r);
    return mark !== 0 && mark !== 4;
  }

  /** Whether a person asked the project's lead to start again (`project_set` leadRestart), even on the profile it runs on. */
  leadRestartAsked(r: ProjectRef): boolean {
    return this.switchMark(r) === 2;
  }

  leadSwitchSet(r: ProjectRef, due: boolean | "asked" | "model"): void {
    this.db.conn.query("UPDATE leads SET switch_due = ? WHERE machine_id = ? AND project_id = ? AND switch_due != 4").run(due === "model" ? 3 : due === "asked" ? 2 : due ? 1 : 0, r.machineId, r.projectId);
  }

  /** The projects whose lead waits to start again on its current profile. */
  leadsSwitchDue(): ProjectRef[] {
    return this.db
      .all<{ machine_id: string; project_id: string }>("SELECT machine_id, project_id FROM leads WHERE switch_due BETWEEN 1 AND 3 ORDER BY machine_id, project_id")
      .map((row) => ({ machineId: row.machine_id, projectId: row.project_id }));
  }

  /** The MCP servers the project's lead thread started with; undefined for one started before fleetd kept them. */
  leadMcpGet(r: ProjectRef, threadId: string): unknown {
    const row = this.db.all<{ data: string }>("SELECT data FROM lead_mcp WHERE machine_id = ? AND project_id = ? AND thread_id = ?", [
      r.machineId,
      r.projectId,
      threadId,
    ])[0];
    if (!row) return undefined;
    try {
      return JSON.parse(row.data);
    } catch {
      return undefined;
    }
  }

  leadMcpPut(r: ProjectRef, threadId: string, set: unknown): void {
    this.db.conn
      .query(
        `INSERT INTO lead_mcp (machine_id, project_id, thread_id, data) VALUES (?, ?, ?, ?)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET thread_id = excluded.thread_id, data = excluded.data`,
      )
      .run(r.machineId, r.projectId, threadId, JSON.stringify(set));
  }

  leadsList(): StoredLead[] {
    return this.db.all<LeadRow>("SELECT * FROM leads ORDER BY machine_id, project_id").map(leadOf);
  }

  /** Creates a draft: open, with no brief. A repeated `clientRequestId` in the same project returns the first one. */
  workstreamCreate(input: NewWorkstream): { workstream: Workstream; created: boolean } {
    return this.db.transaction((c) => {
      const r = input.projectRef;
      if (input.clientRequestId !== undefined) {
        const existing = c
          .query<{ data: string }, [string, string, string]>(
            "SELECT data FROM workstreams WHERE machine_id = ? AND project_id = ? AND client_request_id = ?",
          )
          .get(r.machineId, r.projectId, input.clientRequestId);
        if (existing) return { workstream: JSON.parse(existing.data) as Workstream, created: false };
      }
      const { n } = c
        .query<{ n: number }, [string, string, string | null, string | null]>(
          "INSERT INTO workstreams (machine_id, project_id, client_request_id, automation_revision, state, data) VALUES (?, ?, ?, ?, 'open', '') RETURNING n",
        )
        .get(r.machineId, r.projectId, input.clientRequestId ?? null, input.automationRevision ?? null) as { n: number };
      const workstream: Workstream = {
        workstreamId: `W${n}`,
        projectRef: r,
        title: input.title,
        source: { text: input.text, channel: input.channel, by: input.by, at: input.at },
        state: "open",
        createdAt: input.at,
        updatedAt: input.at,
        ...(input.startedBy ? { startedBy: input.startedBy } : {}),
        ...(input.fromMail ? { fromMail: true as const } : {}),
      };
      c.query("UPDATE workstreams SET state = ?, data = ?, model_chips = ? WHERE n = ?")
        .run(workstream.state, encodeWorkstream(workstream), input.chips?.length ? JSON.stringify(input.chips) : null, n);
      return { workstream, created: true };
    });
  }

  workstreamGet(id: string): Workstream | undefined {
    return readWorkstream(this.db.conn, id);
  }

  workstreamPut(w: Workstream): void {
    this.db.conn.query("UPDATE workstreams SET state = ?, data = ? WHERE n = ?").run(w.state, encodeWorkstream(w), workstreamNumber(w.workstreamId));
  }

  /** Newest first. */
  workstreamsList(filter: WorkstreamFilter): Workstream[] {
    return workstreamsList(this.db.conn, filter);
  }

  /** Which project a workstream belongs to. */
  projectOf(id: string): ProjectRef | undefined {
    return this.workstreamGet(id)?.projectRef;
  }

  /** A project's open workstreams' ids, newest first. */
  openIn(r: ProjectRef, limit: number): string[] {
    return this.workstreamsList({ projectRef: r, state: "open", limit }).map((w) => w.workstreamId);
  }
}
