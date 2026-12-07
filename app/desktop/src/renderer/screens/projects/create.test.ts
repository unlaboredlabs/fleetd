import { describe, expect, it } from "vitest";
import type { HubEvent } from "./contracts";
import { createStep, initialCreate, type Call, type CreateState, type Draft, type Outcome } from "./create";

const live: CreateState = { ...initialCreate, live: true };
const inspect = { ci: { workflows: [], requiredChecks: [] }, merge: { protected: false, rulesets: [] }, leadNeeds: "a plain folder", notes: [] };
const made = (path = "/home/w/fleetd/projects/shop"): Outcome => ({ ok: true, output: { machineId: "devbox", path, projectId: "p1", created: true, inspect } });
const ev = (seq: number, type: string, data: Record<string, unknown>): HubEvent => ({ seq, at: "2026-11-17T10:00:00.000Z", type, machineId: "devbox", projectId: "p1", summary: "", data });

const start = (draft: Draft) => createStep(live, { t: "start", draft });

describe("a new bot", () => {
  it("whose answer is lost to a drop says so, never that it failed outright", () => {
    const [s, calls] = start({ name: "Shop", machineId: "devbox", repos: [] });
    const [lost] = createStep(s, { t: "answer", call: calls[0] as Call, outcome: { ok: false, error: { code: "disconnected", message: "closed" } } });
    expect(lost.phase).toMatchObject({ kind: "failed", message: "Lost the connection to the workspace before it answered." });
  });
});

describe("its repos", () => {
  const cloning = () => {
    const [s, calls] = start({ name: "Shop", machineId: "devbox", repos: [{ kind: "clone", repo: "acme/api" }, { kind: "clone", repo: "acme/web" }] });
    const [m, repoCalls] = createStep(s, { t: "answer", call: calls[0] as Call, outcome: made() });
    return { m, api: repoCalls[0] as Call, web: repoCalls[1] as Call };
  };

  it("follow a clone's progress by its addId, events before its answer included, to added", () => {
    const { m, api } = cloning();
    // The clone's first event beats the answer naming it.
    let s = createStep(m, { t: "event", event: ev(5, "project.clone_progress", { addId: "a1", repo: "acme/api", path: "/home/w/src/api", phase: "receiving", percent: 10 }) })[0];
    expect(s.early).toHaveLength(1);
    s = createStep(s, { t: "answer", call: api, outcome: { ok: true, output: { path: "/home/w/src/api", addId: "a1" } } })[0];
    expect(s.jobs[0]?.state).toEqual({ t: "adding", detail: "Receiving objects 10%", fraction: 0.1 });
    s = createStep(s, { t: "event", event: ev(6, "project.clone_progress", { addId: "a1", repo: "acme/api", path: "/home/w/src/api", phase: "receiving", percent: 42 }) })[0];
    expect(s.jobs[0]?.state).toMatchObject({ fraction: 0.42 });
    s = createStep(s, { t: "event", event: ev(7, "project.added", { addId: "a1", created: true, path: "/home/w/src/api", title: "Shop", inspect }) })[0];
    expect(s.jobs[0]?.state).toEqual({ t: "added", path: "/home/w/src/api" });
    // Another add's events are none of its business.
    s = createStep(s, { t: "event", event: ev(8, "project.add_failed", { addId: "zz", code: "clone_failed", message: "no", path: "/x" }) })[0];
    expect(s.jobs[0]?.state.t).toBe("added");
  });

  it("whose clone folder already holds the repo, no bot using it, offer to use that copy or make a separate one", () => {
    const { m, api } = cloning();
    const error = { code: "invalid", reason: "same_repo_there", message: "devbox already has a copy of acme/api at /home/w/src/api", fix: "Use the same copy, or make a separate one" };
    const s = createStep(m, { t: "answer", call: api, outcome: { ok: false, error } })[0];
    expect(s.jobs[0]?.state).toEqual({ t: "failed", message: "There's already a copy at ~/src/api.", existing: true, unused: true, at: "/home/w/src/api" });
    const [again, calls] = createStep(s, { t: "retry", key: "gh:acme/api", use: "same" });
    expect(calls[0]?.input).toEqual({ machineId: "devbox", projectId: "p1", url: "acme/api", useExisting: true });
    const [added] = createStep(again, { t: "answer", call: calls[0] as Call, outcome: { ok: true, output: { path: "/home/w/src/api", repo: { path: "/home/w/src/api" } } } });
    expect(added.jobs[0]?.state).toEqual({ t: "added", path: "/home/w/src/api" });
    const [, copied] = createStep(s, { t: "retry", key: "gh:acme/api", use: "copy" });
    expect(copied[0]?.input).toEqual({ machineId: "devbox", projectId: "p1", url: "acme/api", copy: true });
    // The hub copied it beside a folder another bot uses: the row says so until the clone's progress comes.
    const [copying] = createStep(s, { t: "retry", key: "gh:acme/api", use: "copy" });
    const [started] = createStep(copying, { t: "answer", call: copied[0] as Call, outcome: { ok: true, output: { path: "/home/w/src/api-2", addId: "a9", separateFrom: "/home/w/src/api" } } });
    expect(started.jobs[0]?.state).toEqual({ t: "adding", detail: "Making a separate copy" });
    // An older hub says so only in its fix.
    const old = { code: "invalid", message: "devbox already has a checkout of acme/api at /home/w/src/api", fix: "Add that checkout instead (useExisting), or clone into another folder (dest)" };
    expect(createStep(m, { t: "answer", call: api, outcome: { ok: false, error: old } })[0].jobs[0]?.state).toMatchObject({ existing: true, at: "/home/w/src/api" });
  });

  it("added while the link was down show as added once a snapshot lists them", () => {
    const { m } = cloning();
    const s = createStep(m, {
      t: "snapshot",
      projects: [{ machineId: "devbox", projectId: "p1", title: "Shop", workspaceRoot: "/w", threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: "", repos: [{ name: "api", path: "/home/w/src/api", repoId: "R1", checkout: { machineId: "devbox", projectId: "c1" } }] }],
    })[0];
    expect(s.jobs.map((j) => j.state.t)).toEqual(["added", "adding"]);
  });
});
