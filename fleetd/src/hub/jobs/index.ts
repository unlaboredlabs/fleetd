import type { ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { type JobInput, type JobRecord, type JobResult, validateJob } from "../../shared/jobs.ts";
import type { Hub } from "../api/hub.ts";
import { unknownProject } from "../api/refusals.ts";
import { every } from "../serve/every.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { projectSet } from "../vault/deliver.ts";
import { vault } from "../vault/index.ts";
import { openRawToHub } from "../vault/items.ts";

type Launch = Omit<JobInput, "secretName" | "sealedSecret" | "sealedSetupSecret"> & { timeoutSec: number };

export interface JobPort {
  launch(project: ProjectRef, jobId: string, input: Launch, secret?: Uint8Array, setupSecret?: Uint8Array): Promise<void>;
  release(project: ProjectRef, jobId: string): Promise<number | null>;
}

type Target = ProjectRef & { jobId: string };
const target = "machine_id AS machineId, project_id AS projectId, job_id AS jobId";
const fields = `job_id AS jobId, state, size, created_at AS createdAt, started_at AS startedAt,
  stopped_at AS stoppedAt, exit_code AS exitCode, output_tail AS outputTail, cost_usd AS costUsd`;
const timeout = { state: "timed_out", exitCode: null, outputTail: "" } as const;

function variable(hub: Hub, project: ProjectRef, name: string, jobId: string): Uint8Array {
  const service = vault(hub);
  service.requireOpen();
  const row = projectSet(hub, project).get(name);
  if (!row) throw new ToolError("not_found", "This bot has no such vault variable.");
  const value = service.store.open(row).value;
  if (!value) throw new ToolError("invalid", "The selected variable is empty.");
  service.used({
    ...project, itemId: row.itemId, action: "deliver", atMs: hub.clock.now(), outcome: "ok",
    data: { label: row.label, kind: row.kind, names: [name], host: jobId },
  });
  return Buffer.from(value);
}

export class Jobs {
  private port?: JobPort;
  private releasing = new Set<string>();

  constructor(private readonly hub: Hub) {}

  install(port: JobPort): void {
    this.port = port;
    every(this.hub, "jobs", 1000, () => {
      void this.sweep().catch(() => console.warn("Could not check job deadlines; will retry."));
    });
  }

  show(project: ProjectRef, jobId: string): JobRecord {
    const row = this.hub.db.conn.query<JobRecord, string[]>(
      `SELECT ${fields} FROM model_free_jobs WHERE machine_id = ? AND project_id = ? AND job_id = ?`,
    ).get(project.machineId, project.projectId, jobId);
    if (!row) throw new ToolError("not_found", "No such job in this bot.");
    return row;
  }

  list(project: ProjectRef): JobRecord[] {
    return this.hub.db.all<JobRecord>(
      `SELECT ${fields} FROM model_free_jobs WHERE machine_id = ? AND project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50`,
      [project.machineId, project.projectId],
    );
  }

  async run(project: ProjectRef, request: unknown): Promise<JobRecord> {
    if (!this.port) throw new ToolError("invalid", "Jobs need fleetd's computers. This workspace has none connected.");
    const { secretName, sealedSecret, sealedSetupSecret, ...input } = validateJob(request);
    const bot = store(this.hub).projectGet(project);
    if (!bot || bot.archivedAt !== undefined) throw unknownProject(project);
    const jobId = crypto.randomUUID();
    const setupSecret = sealedSetupSecret ? openRawToHub(this.hub, sealedSetupSecret) : undefined;
    let secret: Uint8Array | undefined;
    try {
      secret = sealedSecret ? openRawToHub(this.hub, sealedSecret) : secretName ? variable(this.hub, project, secretName, jobId) : undefined;
      const now = this.hub.clock.now();
      this.hub.db.conn.query(`INSERT INTO model_free_jobs(job_id, machine_id, project_id, state, size, created_at, deadline_ms)
        VALUES (?, ?, ?, 'starting', ?, ?, ?)`).run(jobId, project.machineId, project.projectId, input.size, isoMs(now), now + input.timeoutSec * 1000);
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

  async cancel(project: ProjectRef, jobId: string): Promise<JobRecord> {
    this.show(project, jobId);
    await this.finish(jobId, { state: "cancelled", exitCode: null, outputTail: "" });
    return this.show(project, jobId);
  }

  async finish(jobId: string, result: JobResult | { state: "cancelled"; exitCode: null; outputTail: "" }): Promise<void> {
    const outputTail = result.outputTail.slice(-16384);
    const row = this.hub.db.conn.query<Target, (string | number | null)[]>(`UPDATE model_free_jobs
      SET state = ?, stopped_at = ?, exit_code = ?, output_tail = ? WHERE job_id = ? AND stopped_at IS NULL RETURNING ${target}`)
      .get(result.state, isoMs(this.hub.clock.now()), result.exitCode, outputTail, jobId);
    if (row) await this.release(row);
    else if (outputTail) {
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
    } catch {
      console.warn(`Could not release job ${jobId}; will retry.`);
    } finally {
      this.releasing.delete(jobId);
    }
  }

  async sweep(): Promise<void> {
    const due = this.hub.db.all<Target & { stopped: number }>(`SELECT ${target}, stopped_at IS NOT NULL AS stopped FROM model_free_jobs
      WHERE released = 0 AND (stopped_at IS NOT NULL OR deadline_ms <= ?)`, [this.hub.clock.now()]);
    await Promise.all(due.map(({ stopped, ...row }) => stopped ? this.release(row) : this.finish(row.jobId, timeout)));
  }
}

export const jobs = (hub: Hub) => hub.area("jobs", (owner) => new Jobs(owner));
