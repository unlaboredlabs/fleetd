import { describe, expect, it } from "vitest";
import { createStep, initialCreate, type Call, type CreateState, type Draft, type Outcome } from "./create";
import { repoSearch } from "./discovery";

const live: CreateState = { ...initialCreate, live: true };
const inspect = { ci: { workflows: [], requiredChecks: [] }, merge: { protected: false, rulesets: [] }, leadNeeds: "a plain folder", notes: [] };
const made = (path = "/home/w/fleetd/projects/shop"): Outcome => ({ ok: true, output: { machineId: "devbox", path, projectId: "p1", created: true, inspect } });

const start = (draft: Draft) => createStep(live, { t: "start", draft, projects: [] });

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
});

describe("a create whose answer was lost", () => {
  const bot = (projectId: string, title: string) => ({ machineId: "hosted", projectId, title, workspaceRoot: `/bots/${projectId}`, threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: "" });
  const lose = (code: string) => {
    const [s, calls] = createStep(live, { t: "start", draft: { name: "Shop", repos: [{ kind: "clone", repo: "acme/shop" }] }, projects: [bot("old", "Shop")] });
    return createStep(s, { t: "answer", call: calls[0] as Call, outcome: { ok: false, error: { code, message: "No answer." } } })[0];
  };

  it("goes on with the bot once the workspace lists it: its repos are added, and no second bot is made", () => {
    const lost = lose("disconnected");
    expect(lost.phase.kind).toBe("failed");
    const [s, calls] = createStep(lost, { t: "listed", projects: [bot("old", "Shop"), bot("new", "Shop")] });
    expect(s.phase).toMatchObject({ kind: "made", bot: { project: { projectId: "new" } } });
    expect(calls).toEqual([expect.objectContaining({ kind: "repo", input: { machineId: "hosted", projectId: "new", url: "acme/shop" } })]);
    // Listed again: nothing more goes out.
    expect(createStep(s, { t: "snapshot", projects: [bot("new", "Shop")] })[1]).toEqual([]);
  });

  it("stays failed when only the bots from before are there, or another name's", () => {
    const [s, calls] = createStep(lose("timeout"), { t: "snapshot", projects: [bot("old", "Shop"), bot("new", "Docs")] });
    expect(s.phase.kind).toBe("failed");
    expect(calls).toEqual([]);
  });

  it("is over once the person goes back, and never starts after a plain refusal", () => {
    const [form] = createStep(lose("offline"), { t: "back" });
    expect(createStep(form, { t: "listed", projects: [bot("new", "Shop")] })[0].phase.kind).toBe("form");
    expect(createStep(lose("invalid"), { t: "listed", projects: [bot("new", "Shop")] })[0].phase.kind).toBe("failed");
  });
});
