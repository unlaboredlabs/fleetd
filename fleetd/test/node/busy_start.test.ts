// A machine too busy to start an agent's program in time: the session keeps its message and waits for its next start,
// a real fault still says so at once, and a stop reaches a start that is still under way. The start is held back by the
// fake host itself (fake-host.ts, `held-starts`), with no load on this machine.
import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launch as launchHost, LaunchError, readRegistration } from "../../src/node/runner/host.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import * as worktree from "../../src/node/worktree/index.ts";
import type { NodeFrame } from "../../src/node/wire.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, procAlive, sessionConfig, until } from "./session-kit.ts";

const home = tempHome();
const repo = join(home.dir, "repo");
const frames: NodeFrame[] = [];
const config = sessionConfig(home.dir);
let service: SessionService;
const { call, ok } = hubCalls(() => service);
setDefaultTimeout(30_000);

const held = join(config.home, "held-starts");
/** While held, no agent's program comes up, and the node waits a moment for it instead of ten seconds. */
const hold = () => {
  writeFileSync(held, "");
  config.startTimeoutMs = 200;
};
const release = () => {
  rmSync(held, { force: true });
  delete config.startTimeoutMs;
};
const run = (id: string, runId: string) => service.store.runs(id).find((r) => r.id === runId);
const failed = (id: string) =>
  frames.flatMap((f) => {
    const e = f.t === "machine_event" ? (f.event as { type: string; sessionId?: string; run?: { id: string; status: string; failure?: { class: string } } }) : undefined;
    return e?.sessionId === id && e.run?.status === "failed" ? [e.run.failure?.class] : [];
  });
const launch = (sessionId: string, more: Record<string, unknown> = {}) => ({
  sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, role: "worker", runId: `${sessionId}-1`, prompt: "the brief", ...more,
});

beforeAll(async () => {
  gitRepo(repo);
  service = await SessionService.start(config);
  service.attach((f) => frames.push(f));
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  await ok("subscribe", { caughtUp: true });
});
afterAll(async () => {
  release();
  await service.stopAll();
  home.done();
});

for (const [name, setup] of [["", undefined], [" after its setup", { commands: ["echo ran >> setup.log"] }]] as const) {
  test(`a new agent${name} whose program doesn't come up in time keeps its brief for the next start`, async () => {
    const id = setup ? "busy-setup" : "busy-new";
    const workspace = { type: "worktree", branch: `fleetd/${id}`, baseRef: "main" };
    hold();
    expect((await ok("launch", launch(id, { workspace, ...(setup ? { setup } : {}) }))).kind).toBe("launched");
    await until("the start to give up", () => run(id, `${id}-1`)?.status === "failed");
    expect(run(id, `${id}-1`)?.failure).toMatchObject({ class: "busy", message: expect.stringContaining("no host came up: it hadn't started claude after") });
    release();
    await ok("send", { sessionId: id, runId: `${id}-2`, text: "carry on" });
    await until("the second start", () => run(id, `${id}-2`)?.status === "completed");
    const said = service.store.message(id, `msg-${id}-2`)?.text ?? "";
    expect(said.startsWith("ok: the brief")).toBe(true);
    expect(said.endsWith("carry on")).toBe(true);
    // The brief once, and setup, which had run, not again.
    expect(said.split("the brief")).toHaveLength(2);
    if (setup) expect(await Bun.file(join(service.store.session(id)!.local.cwd, "setup.log")).text()).toBe("ran\n");
    await ok("stop", { sessionId: id });
  });
}

test("a message to an agent whose program doesn't come up in time is taken, and kept", async () => {
  await ok("launch", launch("busy-more"));
  await until("the first turn", () => run("busy-more", "busy-more-1")?.status === "completed");
  await ok("stop", { sessionId: "busy-more" });
  hold();
  expect(await ok("send", { sessionId: "busy-more", runId: "busy-more-2", text: "one more thing" })).toMatchObject({ kind: "sent", queued: false });
  expect(run("busy-more", "busy-more-2")?.failure?.class).toBe("busy");
  release();
  await ok("send", { sessionId: "busy-more", runId: "busy-more-3", text: "carry on" });
  await until("the next turn", () => run("busy-more", "busy-more-3")?.status === "completed");
  expect(service.store.message("busy-more", "msg-busy-more-3")?.text).toBe("ok: one more thing\n\ncarry on");
  await ok("stop", { sessionId: "busy-more" });
});

test("a program that isn't there or ends at once is a real fault, never a busy machine", async () => {
  const start = (fleetd: string[]) =>
    launchHost({ fleetd, dir: join(home.dir, "hosts-direct", "x"), sessionId: "x", program: "/bin/true", args: [], cwd: repo, env: {} }).then(
      () => undefined,
      (error: unknown) => (error instanceof LaunchError ? { busy: error.busy, message: error.message } : undefined),
    );
  expect(await start([join(home.dir, "no-such-program")])).toMatchObject({ busy: false });
  expect(await start(["/bin/false"])).toMatchObject({ busy: false, message: expect.stringContaining("it exited at once") });
});

test("a stop reaches a launch that is still making its folder: it never starts an agent, then or later", async () => {
  const entered = Promise.withResolvers<void>();
  const fetching = Promise.withResolvers<void>();
  const { freshBase } = worktree;
  const spy = spyOn(worktree, "freshBase").mockImplementation(async (...args) => {
    entered.resolve();
    await fetching.promise;
    return freshBase(...args);
  });
  try {
    const late = call("launch", launch("late-launch", { workspace: { type: "worktree", branch: "fleetd/late-launch", baseRef: "main" } }));
    await entered.promise;
    // Answered while the launch still hangs: whoever gave up on it knows now that it won't run.
    expect(await ok("stop", { sessionId: "late-launch" })).toEqual({ kind: "done" });
    fetching.resolve();
    expect((await late).result).toMatchObject({ err: { code: "invalid", message: expect.stringContaining("was stopped before it started") } });
    expect(service.store.session("late-launch")).toBeUndefined();
    expect(existsSync(join(config.home, "hosts", "late-launch"))).toBe(false);
  } finally {
    spy.mockRestore();
  }
});

test("a stop while the program is still coming up ends it once it is there", async () => {
  hold();
  delete config.startTimeoutMs;
  const late = call("launch", launch("late-program"));
  await until("the start to be under way", () => run("late-program", "late-program-1")?.status === "starting" && existsSync(join(config.home, "hosts", "late-program")));
  const stopped = ok("stop", { sessionId: "late-program" });
  await until("the run to be ended", () => run("late-program", "late-program-1")?.status === "interrupted");
  release();
  await stopped;
  await late;
  const host = readRegistration(join(config.home, "hosts", "late-program"));
  await until("its program to be gone", () => !host || !procAlive(host.hostPid));
  expect(failed("late-program")).toEqual([]);
  expect(service.store.message("late-program", "msg-late-program-1")).toBeUndefined();
});
