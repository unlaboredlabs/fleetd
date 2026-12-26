// What a project's Skills, Artifacts and Watching screens last read, kept a moment for each hub so going between a list
// and what is in it doesn't ask again: one kind of read (a list, or an item at a version), dropped as a whole for a project.
import type { ProjectRef } from "../../desktop";
import type { Hub } from "./api";

export const ref = (p: ProjectRef): ProjectRef => ({ machineId: p.machineId, projectId: p.projectId });
export const sameProject = (a: ProjectRef | undefined, b: ProjectRef): boolean => a?.machineId === b.machineId && a.projectId === b.projectId;

const TTL_MS = 15_000;

interface Reads<R> {
  readonly done: Map<string, { readonly value: R; readonly at: number }>;
  readonly pending: Map<string, Promise<R>>;
}

export class ProjectReads<R extends { readonly ok: boolean }> {
  readonly #byHub = new WeakMap<Hub, Reads<R>>();
  /** The version an item's newest read holds. */
  readonly #newest: (value: R) => number | undefined;

  constructor(newest: (value: R) => number | undefined = () => undefined) {
    this.#newest = newest;
  }

  #key(p: ProjectRef, item = "", version?: number): string {
    return `${p.machineId}/${p.projectId}\0${item}\0${version === undefined ? "cur" : String(version)}`;
  }

  /** What was read less than 15 s ago. A version by its number never changes, so it stays; one that is the newest may be kept as that. */
  peek(hub: Hub, p: ProjectRef, item?: string, version?: number): R | undefined {
    const done = this.#byHub.get(hub)?.done;
    if (version !== undefined) {
      const hit = done?.get(this.#key(p, item, version));
      if (hit !== undefined) return hit.value;
    }
    const cur = done?.get(this.#key(p, item));
    if (cur === undefined || Date.now() - cur.at >= TTL_MS) return undefined;
    return version === undefined || this.#newest(cur.value) === version ? cur.value : undefined;
  }

  /** What is kept, else what `ask` answers, asked once for everyone who wants it meanwhile. `force`: asked in any case. */
  read(hub: Hub, p: ProjectRef, ask: () => Promise<R>, { item, version, force = false }: { item?: string; version?: number | undefined; force?: boolean } = {}): Promise<R> {
    const kept = this.peek(hub, p, item, version);
    if (kept !== undefined && !force) return Promise.resolve(kept);
    const reads = this.#byHub.get(hub) ?? { done: new Map(), pending: new Map() };
    this.#byHub.set(hub, reads);
    const key = this.#key(p, item, version);
    const inflight = reads.pending.get(key);
    if (inflight !== undefined && !force) return inflight;
    const run: Promise<R> = ask().then((value) => {
      // A read still out when its project was dropped was asked before what changed: its answer isn't kept.
      if (reads.pending.get(key) !== run) return value;
      reads.pending.delete(key);
      if (value.ok) reads.done.set(key, { value, at: Date.now() });
      return value;
    });
    reads.pending.set(key, run);
    return run;
  }

  drop(hub: Hub, p: ProjectRef): void {
    const reads = this.#byHub.get(hub);
    const prefix = `${p.machineId}/${p.projectId}\0`;
    for (const map of [reads?.done, reads?.pending]) for (const key of map?.keys() ?? []) if (key.startsWith(prefix)) map?.delete(key);
  }
}
