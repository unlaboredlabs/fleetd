import { describe, expect, it } from "vitest";
import { createStep, failedLine, initialCreate, type Call, type CreateState, type Draft, type Outcome } from "./create";
import { repoSearch } from "./discovery";

const live: CreateState = { ...initialCreate, live: true };
const inspect = { ci: { workflows: [], requiredChecks: [] }, merge: { protected: false, rulesets: [] }, leadNeeds: "a plain folder", notes: [] };
const made = (path = "/home/w/fleetd/projects/shop"): Outcome => ({ ok: true, output: { machineId: "devbox", path, projectId: "p1", created: true, inspect } });

const start = (draft: Draft) => createStep(live, { t: "start", draft });

describe("its repos", () => {
  it("offers an access check only after discovery finishes with no match or error", () => {
    const found = { workers: [], found: [], problems: [] };
    expect(repoSearch("missing", null, []).empty).toBeUndefined();
    expect(repoSearch("missing", found, []).empty).toBe("No matching repos.");
    expect(repoSearch("acme/shop", found, []).empty).toBeUndefined();
    expect(repoSearch("missing", { ...found, problems: [{ message: "Offline" }] }, []).empty).toBeUndefined();
  });

  it("only waits to say hello when a repo is coming", () => {
    const [, empty] = start({ name: "Notes", machineId: "devbox", repos: [] });
    const [, cloning] = start({ name: "Shop", machineId: "devbox", repos: [{ kind: "clone", repo: "acme/shop" }] });
    expect(empty[0]?.input).not.toHaveProperty("intro");
    expect(cloning[0]?.input).toMatchObject({ create: true, gitInit: false, intro: true });
  });

  const cloning = () => {
    const [s, calls] = start({ name: "Shop", machineId: "devbox", repos: [{ kind: "clone", repo: "acme/api" }, { kind: "clone", repo: "acme/web" }] });
    const [m, repoCalls] = createStep(s, { t: "answer", call: calls[0] as Call, outcome: made() });
    return { m, api: repoCalls[0] as Call, web: repoCalls[1] as Call };
  };

  it("added while the link was down show as added once a snapshot lists them", () => {
    const { m } = cloning();
    const s = createStep(m, {
      t: "snapshot",
      projects: [{ machineId: "devbox", projectId: "p1", title: "Shop", workspaceRoot: "/w", threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: "", repos: [{ name: "api", path: "/home/w/src/api", repoId: "R1", checkout: { machineId: "devbox", projectId: "c1" } }] }],
    })[0];
    expect(s.jobs.map((j) => j.state.t)).toEqual(["added", "adding"]);
  });

  it("says only what couldn't be added, once every repo is settled", () => {
    const { m, api, web } = cloning();
    const added: Outcome = { ok: true, output: { path: "/home/w/src/api", next: "" } };
    const refused: Outcome = { ok: false, error: { code: "forbidden", message: "No access to acme/web" } };
    const half = createStep(m, { t: "answer", call: web, outcome: refused })[0];
    expect(failedLine(half)).toBeNull();
    expect(failedLine(createStep(half, { t: "answer", call: api, outcome: added })[0])).toBe("Couldn't add web to Shop");
    const all = createStep(createStep(m, { t: "answer", call: api, outcome: added })[0], { t: "answer", call: web, outcome: added })[0];
    expect(all.jobs.map((j) => j.state.t)).toEqual(["added", "added"]);
    expect(failedLine(all)).toBeNull();
  });
});
