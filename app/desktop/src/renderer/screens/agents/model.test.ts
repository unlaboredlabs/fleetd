import { describe, expect, it } from "vitest";
import type { LaneStatus, WorkItem } from "../../../shared/contracts";
import type { LiveAgent } from "../../src/data/selectors";
import {
  elsewhere,
  nextExpiry,
  projectList,
  type WorkListAnswer,
} from "./model";

describe("the Agents tab's list", () => {
  const ref = { machineId: "devbox", projectId: "api" };
  const agent = (laneId: string, status: LaneStatus, startedAt: string, more: Partial<LiveAgent["row"]> = {}): LiveAgent => ({
    id: `devbox/api/${laneId}`,
    project: "devbox/api",
    row: { laneId, status, startedAt, title: laneId, role: "implementer", projectRef: ref, projectTitle: "api", workstreamId: `W-${laneId}`, ...more },
  });
  const ids = (list: readonly LiveAgent[]) => list.map((a) => a.row.laneId);

  it("is one flat list: waiting on you, then working now, then idle; newest started first in each; no lead", () => {
    const all = [
      agent("lead", "working", "2026-12-01T09:00:00Z", { role: "lead" }),
      agent("old-idle", "idle", "2026-12-01T10:00:00Z"),
      agent("old-working", "working", "2026-12-01T10:05:00Z"),
      agent("new-idle", "idle", "2026-12-01T11:00:00Z"),
      agent("stalled", "stalled", "2026-12-01T11:10:00Z"),
      agent("new-working", "starting", "2026-12-01T11:20:00Z"),
      agent("needs-you", "waiting", "2026-12-01T09:30:00Z"),
      agent("queued", "queued", "2026-12-01T11:30:00Z"),
    ];
    expect(ids(projectList(all, "devbox/api"))).toEqual(["needs-you", "new-working", "stalled", "old-working", "queued", "new-idle", "old-idle"]);
  });

  it("keeps a row in place while its line changes, and moves it only when it starts or stops working", () => {
    const a = agent("a", "working", "2026-12-01T10:00:00Z");
    const b = agent("b", "working", "2026-12-01T11:00:00Z");
    const c = agent("c", "idle", "2026-12-01T12:00:00Z");
    expect(ids(projectList([a, b, c], "devbox/api"))).toEqual(["b", "a", "c"]);
    const talking = { ...a, row: { ...a.row, live: { laneId: "a", status: "working" as const, activity: { activity: { kind: "writing" as const } } } } } as LiveAgent;
    expect(ids(projectList([talking, b, c], "devbox/api"))).toEqual(["b", "a", "c"]);
    expect(ids(projectList([a, { ...b, row: { ...b.row, status: "idle" } }, c], "devbox/api"))).toEqual(["a", "c", "b"]);
  });
});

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

