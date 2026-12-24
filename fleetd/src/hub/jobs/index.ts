import type { ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { decodeJobAck, type JobAck, type JobInput, type JobRecord, type JobResult, validateAttemptRef, validateJob } from "../../shared/jobs.ts";
import type { Hub } from "../api/hub.ts";
import { unknownProject } from "../api/refusals.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { envRows, notNamed } from "../vault/deliver.ts";
import { vault } from "../vault/index.ts";
import { openRawToHub } from "../vault/items.ts";

type Launch = Omit<JobInput, "secretName" | "sealedSecret" | "setupSecretName" | "sealedSetupSecret"> & { timeoutSec: number };

export interface JobPort {
  launch(project: ProjectRef, jobId: string, input: Launch, secret?: Uint8Array, setupSecret?: Uint8Array): Promise<void>;
  release(project: ProjectRef, jobId: string): Promise<number | null>;
}

type Target = ProjectRef & { jobId: string };
const target = "machine_id AS machineId, project_id AS projectId, job_id AS jobId";
type Row = Omit<JobRecord, "ack"> & { ack: string };
const fields = `job_id AS jobId, attempt_ref AS attemptRef, ack, state, size, created_at AS createdAt, started_at AS startedAt,
  stopped_at AS stoppedAt, exit_code AS exitCode, output_tail AS outputTail, cost_usd AS costUsd`;
const timeout = { state: "timed_out", exitCode: null, outputTail: "" } as const;

function record({ ack, ...job }: Row): JobRecord {
  return ack === "{}" ? job : { ...job, ack: JSON.parse(ack) };
}

/** The caller's own variable `name`: one its sessions start with (its order's over its bot's), as vault_items lists. */
function variable(hub: Hub, project: ProjectRef, order: string | undefined, name: string, jobId: string): Uint8Array {
  const service = vault(hub);
  service.requireOpen();
  const row = envRows(hub, project, order).find((x) => x.envName === name);
  if (!row && notNamed(hub, project, order).includes(name)) {
    if (order === undefined) throw new ToolError("not_found", `${name} is kept for the orders that name it.`, "A job of an agent of such an order may use it.");
    throw new ToolError("not_found", `${name} is kept for the orders that name it, and this one doesn't.`, "Tell your lead by name: it names the variable for an order with vault_share.");
  }
  if (!row) throw new ToolError("not_found", "This bot has no such vault variable.");
  const value = service.store.open(row).value;
  if (!value) throw new ToolError("invalid", "The selected variable is empty.");
  service.used({
    ...project, itemId: row.itemId, action: "deliver", atMs: hub.clock.now(), outcome: "ok",
    data: { label: row.label, kind: row.kind, names: [name], host: jobId },
  });
  return Buffer.from(value);
}

/** Initial and maximum retry delay when releasing a stopped job fails. */
const RELEASE_RETRY_MIN_MS = 1_000;
const RELEASE_RETRY_MAX_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

export class Jobs {
  private port?: JobPort;
  private releasing = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private installed = false;
  private retryMs = RELEASE_RETRY_MIN_MS;
  private retryAt?: number;

  constructor(private readonly hub: Hub) {}

  install(port: JobPort): void {
    this.port = port;
    if (!this.installed) {
      this.installed = true;
      this.hub.shutdown.signal.addEventListener("abort", () => this.clearTimer(), { once: true });
    }
    this.scheduleNext();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  /** Arms one timer for the earlier of the next running deadline or stopped release retry; sleeps when idle. */
  scheduleNext(): void {
    this.clearTimer();
    if (!this.installed || this.hub.shutdown.signal.aborted) return;
    const rows = this.hub.db.conn
      .query<{ job_id: string; stopped: number; deadline_ms: number }, []>(
        "SELECT job_id, stopped_at IS NOT NULL AS stopped, deadline_ms FROM model_free_jobs WHERE released = 0",
      )
      .all();
    let wakeAt = Number.POSITIVE_INFINITY;
    let hasPendingRetry = false;
    for (const row of rows) {
      if (row.stopped) {
        if (!this.releasing.has(row.job_id)) hasPendingRetry = true;
      } else if (row.deadline_ms < wakeAt) {
        wakeAt = row.deadline_ms;
      }
    }
    const now = this.hub.clock.now();
    if (hasPendingRetry) {
      if (this.retryAt === undefined) this.retryAt = now + this.retryMs;
      wakeAt = Math.min(wakeAt, this.retryAt);
    } else {
      this.retryAt = undefined;
    }
    if (!Number.isFinite(wakeAt)) return;
    const delay = Math.max(0, wakeAt - now);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.sweep()
        .catch(() => console.warn("Could not check job deadlines; will retry."))
        .finally(() => this.scheduleNext());
    }, Math.min(delay, MAX_TIMEOUT_MS));
    this.timer.unref?.();
  }

  /** Whether a background deadline/retry timer is currently armed (tests). */
  hasTimer(): boolean {
    return this.timer !== undefined;
  }

  private find(project: ProjectRef, key: "job_id" | "attempt_ref", value: string): Row | null {
    return this.hub.db.conn.query<Row, string[]>(
      `SELECT ${fields} FROM model_free_jobs WHERE machine_id = ? AND project_id = ? AND ${key} = ?`,
    ).get(project.machineId, project.projectId, value);
  }

  show(project: ProjectRef, jobId: unknown, attemptRef?: unknown): JobRecord {
    if ((jobId === undefined) === (attemptRef === undefined)) throw new ToolError("invalid", "Give exactly one jobId or attemptRef.");
    const row = attemptRef === undefined ? this.find(project, "job_id", String(jobId)) : this.find(project, "attempt_ref", validateAttemptRef(attemptRef));
    if (!row) throw new ToolError("not_found", "No such job in this bot.");
    return record(row);
  }

  list(project: ProjectRef): JobRecord[] {
    return this.hub.db.all<Row>(
      `SELECT ${fields} FROM model_free_jobs WHERE machine_id = ? AND project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50`,
      [project.machineId, project.projectId],
    ).map(record);
  }

  /** `order`: the calling agent's order, whose variables its jobs may name besides the bot's. */
  async run(project: ProjectRef, request: unknown, order?: string): Promise<JobRecord> {
    if (!this.port) throw new ToolError("invalid", "Jobs need fleetd's computers. This workspace has none connected.");
    const { attemptRef = crypto.randomUUID(), secretName, sealedSecret, setupSecretName, sealedSetupSecret, ...input } = validateJob(request);
    const bot = store(this.hub).projectGet(project);
    if (!bot || bot.archivedAt !== undefined) throw unknownProject(project);
    const existing = this.find(project, "attempt_ref", attemptRef);
    if (existing) return record(existing);
    const jobId = crypto.randomUUID();
    const setupSecret = sealedSetupSecret ? openRawToHub(this.hub, sealedSetupSecret) : setupSecretName ? variable(this.hub, project, order, setupSecretName, jobId) : undefined;
    let secret: Uint8Array | undefined;
    try {
      secret = sealedSecret ? openRawToHub(this.hub, sealedSecret) : secretName ? variable(this.hub, project, order, secretName, jobId) : undefined;
      const now = this.hub.clock.now();
      const admitted = this.hub.db.conn.query(`INSERT INTO model_free_jobs(job_id, machine_id, project_id, attempt_ref, state, size, created_at, deadline_ms)
        VALUES (?, ?, ?, ?, 'starting', ?, ?, ?) ON CONFLICT(machine_id, project_id, attempt_ref) DO NOTHING`)
        .run(jobId, project.machineId, project.projectId, attemptRef, input.size, isoMs(now), now + input.timeoutSec * 1000);
      if (!admitted.changes) return this.show(project, undefined, attemptRef);
      this.scheduleNext();
      try {
        await this.port.launch(project, jobId, input, secret, setupSecret);
      } catch {
        await this.finish(jobId, { state: "failed", exitCode: null, outputTail: "Could not launch the job." });
        throw new ToolError("failed", `Could not launch job ${jobId}.`);
      }
    } finally {
      secret?.fill(0);
      setupSecret?.fill(0);
    }
    return this.show(project, jobId);
  }

  started(jobId: string): void {
    this.hub.db.conn.query("UPDATE model_free_jobs SET state = 'running', started_at = ? WHERE job_id = ? AND state = 'starting'")
      .run(isoMs(this.hub.clock.now()), jobId);
  }

  acknowledge(jobId: string, ack: JobAck): void {
    const checked = decodeJobAck(ack);
    if (checked) this.hub.db.conn.query("UPDATE model_free_jobs SET ack = json_patch(ack, ?) WHERE job_id = ? AND stopped_at IS NULL")
      .run(JSON.stringify(checked), jobId);
  }

  async cancel(project: ProjectRef, jobId: string): Promise<JobRecord> {
    this.show(project, jobId);
    await this.finish(jobId, { state: "cancelled", exitCode: null, outputTail: "" });
    return this.show(project, jobId);
  }

  async finish(jobId: string, result: JobResult | { state: "cancelled"; exitCode: null; outputTail: "" }): Promise<void> {
    const outputTail = result.outputTail.slice(-16384);
    const ack = decodeJobAck("ack" in result ? result.ack : undefined);
    const stopCause = result.state === "cancelled" ? "cancel" : result.state === "timed_out" ? "timeout"
      : ack?.stopCause ?? (result.exitCode === null ? "lost" : "exit");
    const evidence = JSON.stringify({ ...ack, stopCause });
    const row = this.hub.db.conn.query<Target, (string | number | null)[]>(`UPDATE model_free_jobs
      SET state = ?, stopped_at = ?, exit_code = ?, output_tail = ?, ack = json_patch(ack, ?)
      WHERE job_id = ? AND stopped_at IS NULL RETURNING ${target}`)
      .get(result.state, isoMs(this.hub.clock.now()), result.exitCode, outputTail, evidence, jobId);
    if (row) return this.release(row);
    if (result.state === "timed_out" && ack) {
      this.hub.db.conn.query(`UPDATE model_free_jobs SET ack = json_patch(ack, ?)
        WHERE job_id = ? AND state = 'timed_out' AND json_extract(ack, '$.finalAt') IS NULL`).run(evidence, jobId);
    }
    if (outputTail) {
      this.hub.db.conn.query("UPDATE model_free_jobs SET output_tail = ? WHERE job_id = ? AND state = 'timed_out' AND output_tail = ''")
        .run(outputTail, jobId);
    }
  }

  private async release({ jobId, ...project }: Target): Promise<void> {
    if (!this.port || this.releasing.has(jobId)) return;
    this.releasing.add(jobId);
    try {
      const cost = await this.port.release(project, jobId);
      this.hub.db.conn.query("UPDATE model_free_jobs SET released = 1, cost_usd = ? WHERE job_id = ?").run(cost, jobId);
      this.retryMs = RELEASE_RETRY_MIN_MS;
      this.retryAt = undefined;
    } catch {
      console.warn(`Could not release job ${jobId}; will retry.`);
      this.retryAt = this.hub.clock.now() + this.retryMs;
      this.retryMs = Math.min(this.retryMs * 2, RELEASE_RETRY_MAX_MS);
    } finally {
      this.releasing.delete(jobId);
      this.scheduleNext();
    }
  }

  async sweep(): Promise<void> {
    const due = this.hub.db.all<Target & { stopped: number }>(`SELECT ${target}, stopped_at IS NOT NULL AS stopped FROM model_free_jobs
      WHERE released = 0 AND (stopped_at IS NOT NULL OR deadline_ms <= ?)`, [this.hub.clock.now()]);
    const pending = due.map(({ stopped, ...row }) => stopped ? this.release(row) : this.finish(row.jobId, timeout));
    // Re-arm immediately so running siblings keep their deadline timer even while a due release retry is slow.
    this.scheduleNext();
    await Promise.all(pending);
    this.scheduleNext();
  }
}

export const jobs = (hub: Hub) => hub.area("jobs", (owner) => new Jobs(owner));
