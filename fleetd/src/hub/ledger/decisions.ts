// The keyed decision log, scoped workstream → project → global. A lead
// asks a person in chat and logs the answer here with `decide`, which is how it never asks twice. Every write runs
// in one BEGIN IMMEDIATE transaction that a refusal rolls back; events are appended after the commit.
import type { Decision, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { events, type NewEvent } from "../store/events.ts";
import { isoMs } from "../store/time.ts";
import * as repo from "./repo.ts";
import { notActive, recordedEvent, retiredEvent } from "./rules.ts";

export { recordedEvent, retiredEvent } from "./rules.ts";

/** What `overturn` did: the decision taken back, and the one that replaced it, if any. */
export type Overturned = { overturned: Decision; replacement?: Decision };

/** The hub's decisions, `hub.area("decisions")`. */
export const decisions = (hub: Hub) => hub.area("decisions", (h) => new Decisions(h));

export class Decisions {
  constructor(private readonly hub: Hub) {}

  /** Appends after a commit. A failed append is logged: the write it announces already happened. */
  private emit(event: NewEvent): void {
    try {
      events(this.hub).append(event);
    } catch (error) {
      console.error("ledger event append failed:", error);
    }
  }

  /** Writes an active decision; an active one on the same key and scope becomes superseded. */
  record(input: repo.RecordInput, actor: repo.Actor): Decision {
    const now = this.hub.clock.now();
    const decision = this.hub.db.transaction((db) => repo.recordDecision(db, input, actor, now));
    this.emit(recordedEvent(decision, input.projectRef));
    return decision;
  }

  /**
   * A person overturns an active decision in one write: with `value`, a new decision on its key and scope supersedes
   * it; without, it is retired with who and why. `project` is the decision's project.
   */
  overturn(decisionId: string, value: string | undefined, why: string, project: ProjectRef | undefined, actor: repo.Actor): Overturned {
    const now = this.hub.clock.now();
    const done = this.hub.db.transaction((db): Overturned => {
      const old = repo.getDecision(db, decisionId);
      if (!old) throw new ToolError("not_found", `No decision ${decisionId}.`);
      if (old.state !== "active") throw notActive(decisionId, old.state);
      if (value === undefined) {
        const retired = { by: actor.by, ...(actor.person ? { person: actor.person } : {}), at: isoMs(now), why };
        return { overturned: repo.retireDecision(db, decisionId, retired) };
      }
      const input: repo.RecordInput = { key: old.key, scope: old.scope, value, why, ...(project ? { projectRef: project } : {}) };
      const replacement = repo.recordDecision(db, input, actor, now);
      return { overturned: repo.getDecision(db, decisionId) as Decision, replacement };
    });
    this.emit(done.replacement ? recordedEvent(done.replacement, project) : retiredEvent(done.overturned, project));
    return done;
  }

  /** The project's project- and workstream-scoped decisions in every state, newest first. */
  history(r: ProjectRef, limit: number): Decision[] {
    return repo.historyInProject(this.hub.db.conn, r, limit);
  }

  get(decisionId: string): Decision | undefined {
    return repo.getDecision(this.hub.db.conn, decisionId);
  }

  /** The decision when it is global or `r`'s; another project's reads as undefined. */
  getIn(decisionId: string, r: ProjectRef): Decision | undefined {
    return repo.getDecisionIn(this.hub.db.conn, decisionId, r);
  }

  /**
   * The decisions `text` cites, oldest first: by id (`D12`), when global or the project's, and the active ones in the
   * project's chain by dotted key (`api.health.path`).
   */
  cited(r: ProjectRef, text: string): Decision[] {
    const idSet = new Set<number>();
    const dottedSet = new Set<string>();
    for (const raw of text.split(/[^A-Za-z0-9._-]+/)) {
      const w = raw.replace(/\.+$/, "");
      if (w === "") continue;
      const n = repo.decisionN(w);
      if (n !== undefined) idSet.add(n);
      if (w.includes(".")) dottedSet.add(w);
    }
    if (idSet.size === 0 && dottedSet.size === 0) return [];
    const cited: Decision[] = [];
    if (idSet.size > 0) cited.push(...repo.getDecisionsInByIds(this.hub.db.conn, [...idSet], r));
    if (dottedSet.size > 0) cited.push(...repo.activeByKeysInChain(this.hub.db.conn, [...dottedSet], r));
    if (cited.length <= 1) return cited;
    cited.sort((a, b) => (repo.decisionN(a.decisionId) ?? 0) - (repo.decisionN(b.decisionId) ?? 0));
    const out: Decision[] = [];
    for (let i = 0; i < cited.length; i++) {
      const d = cited[i] as Decision;
      if (i === 0 || cited[i - 1]?.decisionId !== d.decisionId) out.push(d);
    }
    return out;
  }

  /** FTS5 over key, value and why; best match first, active only. */
  search(query: string, filter: repo.DecisionFilter): Decision[] {
    return repo.searchDecisions(this.hub.db.conn, query, filter);
  }

  /** Active decisions, newest first. */
  list(filter: repo.DecisionFilter): Decision[] {
    return repo.listDecisions(this.hub.db.conn, filter);
  }

  /** The trimmed value of the active global decision on `key` (`policy.tz`, `policy.quiet_hours`, ...). */
  globalValue(key: string): string | undefined {
    return repo.getGlobalValue(this.hub.db.conn, key);
  }
}
