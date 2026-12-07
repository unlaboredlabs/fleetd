import { describe, expect, it } from "vitest";
import type { WorkItem } from "../../../shared/contracts";
import {
  elsewhere,
  nextExpiry,
  type WorkListAnswer,
} from "./model";

describe("work elsewhere on the repo", () => {
  const NOW = Date.parse("2026-10-25T12:00:00.000Z");
  const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
  const H = 3_600_000;
  const api = { machineId: "devbox", projectId: "api" };
  const web = { machineId: "devbox", projectId: "web" };
  const item = (id: string, kind: WorkItem["kind"], more: Partial<WorkItem> = {}): WorkItem => ({
    id,
    kind,
    title: `${id} title`,
    state: "running",
    keys: [],
    paths: [],
    since: iso(-H),
    ...more,
  });
  const claim = (id: string, owner: WorkItem["owner"], state = "active", expiresIn = 9 * H): WorkItem =>
    item(id, "claim", { state, claimId: id, ...(owner === undefined ? {} : { owner }), projectRef: api, expiresAt: iso(expiresIn) });
  const person = { kind: "human_session", keyId: "k-laptop", label: "laptop" } as const;
  const titles: Record<string, string> = { "devbox/api": "api", "devbox/web": "web" };
  const rows = (out: WorkListAnswer) => elsewhere(out, "devbox/api", NOW, (k) => titles[k]);

  it("reads a hub from before recentLandings and claims' expiresAt: no landings, and a claim says only who holds it", () => {
    const { expiresAt: _, ...old } = claim("C2", person);
    const answer: WorkListAnswer = { scope: { repoKey: "github.com/acme/shop", base: "main" }, items: [old, item("T7", "task", { projectRef: web })] };
    expect(rows(answer)).toEqual([
      { id: "C2", tag: "You", title: "C2 title", meta: "held by you (laptop)", dim: false },
      { id: "T7", tag: "Agent", title: "T7 title", meta: "web’s agent · running", dim: false },
    ]);
    expect(nextExpiry(answer, NOW)).toBeUndefined();
  });
});

