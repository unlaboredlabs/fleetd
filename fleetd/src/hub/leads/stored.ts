// A lead and an order as records.ts stores them, without the database.
import type { IntakeChannel, MachineId, ModelChip, ProjectRef, ThreadRef, Workstream, WorkstreamState } from "../../shared/contracts.ts";
import { clip } from "./text.ts";

/** A lead as stored; its `state` (and `parked`) is derived from the lead thread when read. */
export type StoredLead = {
  projectRef: ProjectRef;
  threadId: string;
  /** Where the lead's thread currently runs; undefined means `projectRef.machineId` (migrated bots). */
  threadMachine?: MachineId;
  removed?: true;
  startedAt: string;
  lastWakeAt?: string;
  sessionGeneration: number;
};

/** The machine where `lead`'s thread currently runs (`coalesce(threadMachine, projectRef.machineId)`). */
export const threadMachineOf = (lead: Pick<StoredLead, "projectRef" | "threadMachine">): MachineId =>
  lead.threadMachine ?? lead.projectRef.machineId;

/** The thread reference where `lead` currently runs. */
export const threadOf = (lead: Pick<StoredLead, "projectRef" | "threadMachine" | "threadId">): ThreadRef => ({
  machineId: threadMachineOf(lead),
  threadId: lead.threadId,
});

export const isClosed = (state: WorkstreamState) => state !== "open";

export type NewWorkstream = {
  chips?: ModelChip[];
  projectRef: ProjectRef;
  title: string;
  text: string;
  channel: IntakeChannel;
  by: string;
  at: string;
  clientRequestId?: string;
  startedBy?: Workstream["startedBy"];
  automationRevision?: string;
  fromMail?: true;
};

export type WorkstreamFilter = { projectRef?: ProjectRef; state?: WorkstreamState; limit: number };

/** How an order's request time was found: its source, the chat, or its opening. */
export type RequestedBasis = "source" | "chat" | "opened";
export type Requested = { atMs: number; basis: RequestedBasis };

/** The workstream in the Rust struct's field order, so rows read the same. */
export function encodeWorkstream(w: Workstream): string {
  const o: Record<string, unknown> = { workstreamId: w.workstreamId, projectRef: w.projectRef, title: w.title, source: w.source };
  if (w.brief !== undefined) o.brief = w.brief;
  o.state = w.state;
  if (w.headline !== undefined) o.headline = w.headline;
  if (w.headlineAt !== undefined) o.headlineAt = w.headlineAt;
  o.createdAt = w.createdAt;
  o.updatedAt = w.updatedAt;
  if (w.startedBy !== undefined) o.startedBy = w.startedBy;
  if (w.recurredAt !== undefined) o.recurredAt = w.recurredAt;
  if (w.recovery !== undefined) o.recovery = w.recovery;
  if (w.fromMail !== undefined) o.fromMail = w.fromMail;
  return JSON.stringify(o);
}

/** An order's title: its text's first line, trimmed, at most 200 characters. */
export const titleOf = (text: string) => clip((text.trim().split("\n")[0] ?? "").trim(), 200);
