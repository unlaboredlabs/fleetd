// A machine keeps the folders and records of every session it ever ran: thousands. The node links before it goes
// through them, and answers while it does.
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serve, stop } from "../../src/hub/http/index.ts";
import { build } from "../../src/hub/serve/index.ts";
import { store } from "../../src/hub/store/hub_store.ts";
import { staleEnvProjects } from "../../src/node/secrets/env.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { NodeStore, type SessionRow } from "../../src/node/sessions/store.ts";
import type { MachineEventFrame, SessionSummary } from "../../src/shared/sessions.ts";
import { hubHome, tempHome } from "../helpers.ts";
import { hubCalls, sessionConfig, until } from "./session-kit.ts";

const KEPT = 600;
const cleanups: (() => unknown)[] = [];
afterAll(async () => { for (const done of cleanups.splice(0).reverse()) await done(); });

const scratchName = (name: string) => createHash("sha256").update(name).digest("hex").slice(0, 16);
const id = (n: number) => `old-${String(n).padStart(4, "0")}`;

/** A node's home as a stopped one left it: a bot and KEPT ended sessions with their folders, no folder claimed yet. */
async function keptHome(root: string) {
  const home = join(root, "node");
  const project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project);
  const scratch = (n: number) => join(home, "tmp", scratchName(id(n)));
  const work = (n: number) => join(home, "sessions", id(n), "device-work");
  const env = (n: number) => join(home, "sessions", id(n), "env.sh");
  const db = await NodeStore.open(join(home, "sessions.sqlite"));
  db.upsertProject({ projectId: "p1", title: "Demo", workspaceRoot: project, updatedAt: "2026-12-01T10:00:00.000Z" });
  await db.sessionIds();
  db.tx(() => {
    for (let n = 0; n < KEPT; n++) {
      const summary = { sessionId: id(n), projectId: "p1", title: `Task ${n}`, status: "idle", model: "claude-opus-5-5", effort: "high", runtimeMode: "full-access",
        createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z" } as unknown as SessionSummary;
      db.commit({ summary, local: { cwd: project, addDirs: [], configDir: join(root, "claude"), workspaceRoot: project, started: true, systemPrompt: "Standing rules. ".repeat(500) } }, [], false);
      mkdirSync(scratch(n), { recursive: true });
      mkdirSync(work(n), { recursive: true });
      writeFileSync(env(n), "", { mode: 0o600 });
    }
  });
  await db.close();
  return { home, scratch, work, env };
}

/** The turns the event loop gets until `work` is done: between them the link's frames and timers have theirs. */
async function turnsDuring(work: Promise<unknown>): Promise<number> {
  let done = false;
  let turns = 0;
  void work.finally(() => { done = true; });
  while (!done) {
    await new Promise((resolve) => setImmediate(resolve));
    turns++;
  }
  await work;
  return turns;
}

test("a node with hundreds of kept folders and sessions links first and goes through them after", async () => {
  const hubDir = hubHome();
  const { hub, tools } = build(hubDir.dir, { host: "127.0.0.1", port: 0 });
  const server = serve(hub, tools, 0);
  const root = tempHome();
  cleanups.push(hubDir.done, root.done, () => hub.db.close(), () => stop(server), () => hub.shutdown.abort());
  const { home, scratch, work } = await keptHome(root.dir);
  const { token } = hub.auth.nodes.createEnrollToken("devbox", "test");
  const child = Bun.spawn([process.execPath, "-e", `
    globalThis.fetch = async () => { throw new Error("no downloads in tests"); };
    const { startNode } = await import(${JSON.stringify(join(import.meta.dir, "../../src/node/index.ts"))});
    const node = await startNode(${JSON.stringify(home)}, { hub: "http://127.0.0.1:${server.port}", machineId: "devbox", name: "devbox", enrolled: false }, ${JSON.stringify(token)});
    process.on("message", async () => { await node.sessions.housekeep(); process.send("done"); });
  `], { env: { HOME: root.dir, TMPDIR: root.dir, PATH: "/usr/bin:/bin" }, stdout: "ignore", stderr: "ignore", ipc: (message) => { housekept = message === "done"; } });
  let housekept = false;
  cleanups.push(async () => { child.kill("SIGKILL"); await child.exited; });

  await until("the workspace's list of the machine's sessions", () => store(hub).threadGet({ machineId: "devbox", threadId: id(KEPT - 1) }));
  // Not one folder was looked at for that.
  const left = () => Array.from({ length: KEPT }, (_, n) => n).filter((n) => existsSync(work(n))).length;
  expect(left()).toBe(KEPT);
  child.send("housekeep");
  await until("the housekeeping", () => housekept);
  expect(left()).toBe(0);
  expect(existsSync(scratch(0))).toBe(true);
}, 60_000);

test("the node answers while it reads its sessions for the workspace, and what changes meanwhile isn't lost", async () => {
  const root = tempHome();
  cleanups.push(root.done);
  await keptHome(root.dir);
  const service = await SessionService.start(sessionConfig(root.dir));
  cleanups.push(() => service.shutdown());
  const { ok } = hubCalls(() => service);
  const frames: MachineEventFrame[] = [];
  const said = (type: string) => frames.filter((f) => f.event.type === type);
  service.attach((frame) => { if (frame.t === "machine_event") frames.push(frame as never); });

  await ok("subscribe", { caughtUp: true });
  expect(frames).toEqual([]);
  // Answered before the snapshot is out: a changed session read already, and a receipt a snapshot has no place for.
  service.update(id(0), (c) => void (c.row.summary.title = "Renamed"));
  await ok("window", { sessionId: id(1), itemId: "none", before: 1, after: 1 });
  service.store.commit({ ...service.store.session(id(2))!, summary: { ...service.store.session(id(2))!.summary, sessionId: "new" } } as SessionRow, [], false);
  service.imageChanged("p1", { state: "ready" } as never);
  expect(frames).toEqual([]);

  await until("the snapshot", () => said("caught_up").length > 0);
  expect(frames.map((f) => f.event.type).filter((type) => type !== "runner_info")).toEqual(["snapshot", "image", "caught_up"]);
  const { sessions } = said("snapshot")[0]!.event as { sessions: SessionSummary[] };
  expect(sessions).toEqual((await Array.fromAsync(service.store.summaries())));
  expect(sessions).toHaveLength(KEPT + 1);
  expect(sessions[0]!.title).toBe("Renamed");
  // Events go as they come again.
  service.update(id(3), (c) => void (c.row.summary.title = "Later"));
  await service.store.flushed();
  expect(frames.at(-1)!.event).toMatchObject({ type: "session_updated", title: "Later" });
}, 60_000);

test("a link that drops while the sessions are read gets no snapshot, and the next one gets one", async () => {
  const root = tempHome();
  cleanups.push(root.done);
  await keptHome(root.dir);
  const service = await SessionService.start(sessionConfig(root.dir));
  cleanups.push(() => service.shutdown());
  const { ok } = hubCalls(() => service);
  const first: string[] = [];
  const second: string[] = [];
  const into = (out: string[]) => (frame: { t: string }) => { if (frame.t === "machine_event") out.push((frame as unknown as MachineEventFrame).event.type); };
  const detach = service.attach(into(first));
  await ok("subscribe", { caughtUp: true });
  detach();
  service.attach(into(second));
  await ok("subscribe", { caughtUp: true });
  await until("the snapshot", () => second.includes("caught_up"));
  expect(first).toEqual([]);
  expect(second.filter((type) => type === "snapshot")).toHaveLength(1);
}, 60_000);

test("housekeeping and a bot's changed variables leave the node its turns", async () => {
  const root = tempHome();
  cleanups.push(root.done);
  const { scratch, env } = await keptHome(root.dir);
  const service = await SessionService.start(sessionConfig(root.dir));
  cleanups.push(() => service.shutdown());
  const { ok } = hubCalls(() => service);
  expect(service.storage.entry(scratch(0))).toBeNull();
  expect(await turnsDuring(service.housekeep())).toBeGreaterThan(KEPT / 32);
  for (const n of [0, KEPT - 1]) expect(service.storage.entry(scratch(n))).toMatchObject({ kind: "scratch", owner: `session:${id(n)}` });

  await ok("project_env", { projectId: "p1", set: [], remove: ["NONE"] });
  const written = () => Array.from({ length: KEPT }, (_, n) => n).filter((n) => Bun.file(env(n)).size > 0).length;
  // Answered with the stopped sessions' files still to go.
  expect(written()).toBeLessThan(KEPT);
  await until("the last session's variables", () => written() === KEPT);
}, 60_000);

test("a node that stops before every stopped session has a bot's changed variables finishes it at its next start", async () => {
  const root = tempHome();
  cleanups.push(root.done);
  const { env } = await keptHome(root.dir);
  const holding = () => Array.from({ length: KEPT }, (_, n) => env(n).replace(/\.sh$/, "-vars.sh")).filter((path) => existsSync(path) && readFileSync(path, "utf8").includes("made-up-value")).length;
  const first = await SessionService.start(sessionConfig(root.dir));
  const { ok } = hubCalls(() => first);
  await ok("project_env", { projectId: "p1", set: [{ name: "DEMO", value: "made-up-value" }], remove: [] });
  await until("the variable in every session's file", () => holding() === KEPT);
  await ok("project_env", { projectId: "p1", set: [], remove: ["DEMO"] });
  await first.shutdown();
  expect(holding()).toBeGreaterThan(0);

  const next = await SessionService.start(sessionConfig(root.dir));
  cleanups.push(() => next.shutdown());
  await next.housekeep();
  expect(holding()).toBe(0);
  // Finished: the start after this one has nothing left to go through.
  expect(staleEnvProjects(join(root.dir, "node"))).toEqual([]);
}, 60_000);
