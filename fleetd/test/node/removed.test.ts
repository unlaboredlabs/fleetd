// A computer its workspace removed (src/node/index.ts, node/link/index.ts `removedAgainMs`): a whole node re-adopts an
// agent that runs and dials a workspace of the test's own. Told twice that it was removed, it stops the agent and
// leaves its files; told so once, or refused for another reason, it stops nothing.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { marker } from "../../src/node/runner/host.ts";
import { statOf } from "../../src/node/runner/procs.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { keptFile, keptText } from "../../src/shared/share_kept.ts";
import { notEnrolledReason, removedReason } from "../../src/shared/node_link.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

// Reads other processes' environments, which only Linux allows.
const onLinux = test.skipIf(process.platform !== "linux");
const alive = (pid: number) => {
  const p = statOf(pid);
  return p !== undefined && !p.zombie;
};

/** A workspace that answers each hello with the next of `answers` (a refusal's reason, or a welcome), then the last. */
function workspace(answers: (string | "welcome")[]) {
  let hellos = 0;
  const server = Bun.serve({
    port: 0,
    fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      open: (ws) => void ws.send(JSON.stringify({ t: "challenge", nonce: "nonce-1" })),
      message(ws, data) {
        if (typeof data !== "string" || JSON.parse(data).t !== "hello") return;
        const answer = answers[Math.min(hellos++, answers.length - 1)]!;
        if (answer !== "welcome") return ws.close(4001, answer);
        ws.send(JSON.stringify({ t: "welcome", hubId: "fleetd-team", protocol: 1, capabilities: [] }));
        // The workspace's word on a link that is up.
        if (answers[hellos] !== undefined) setTimeout(() => ws.close(4001, answers[hellos++]), 50);
      },
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, hellos: () => hellos };
}

/** A joined computer with one agent running, its unpushed file, something the agent left in the background, and two dev
 * servers that open share links keep: one the agent started, one fleetd started for it. */
async function computer(hub: string) {
  const home = tempHome();
  const repo = join(home.dir, "repo");
  const node = join(home.dir, "node");
  const id = `agent-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  gitRepo(repo);
  const service = await SessionService.start(sessionConfig(home.dir));
  const { ok } = hubCalls(() => service);
  await ok("project_upsert", { projectId: "shop", title: "shop", workspaceRoot: repo });
  await ok("launch", { sessionId: id, runId: "r1", projectId: "shop", title: "t", workspace: { type: "root" }, role: "lead", runtimeMode: "full-access", prompt: "hello" });
  await until("the agent's turn", () => service.store.session(id)?.summary.latestRun?.status === "completed");
  const host = JSON.parse(readFileSync(join(node, "hosts", id, "host.json"), "utf8"));
  const left = Bun.spawn(["sleep", "300"], { env: { PATH: process.env.PATH!, TMPDIR: join(node, "tmp", "x"), FLEETD_RUNNER_SESSION: marker(id) } });
  const shared = [marker(id), undefined].map((m) =>
    Bun.spawn(["setsid", "sleep", "300"], { env: { PATH: process.env.PATH!, ...(m ? { FLEETD_RUNNER_SESSION: m } : {}) } }).pid);
  await until("the dev servers' own groups", () => shared.every((p) => statOf(p)?.pgid === p));
  const untilMs = Date.now() + 3_600_000;
  const kept = keptFile(join(node, "hosts", id));
  writeFileSync(kept, keptText(shared.map((p, i) => ({ port: 4173 + i, untilMs, group: { pid: p, pgid: p, start: statOf(p)!.start }, ...(i ? { owned: true } : {}) }))));
  await service.shutdown();
  writeFileSync(join(repo, "unpushed.txt"), "work\n");
  writeFileSync(join(node, "node.json"), JSON.stringify({ hub, machineId: "devbox", name: "devbox", enrolled: true }));
  mkdirSync(join(home.dir, ".fleetd"), { recursive: true });
  const src = join(import.meta.dir, "../../src/node/index.ts");
  const child = Bun.spawn([process.execPath, "-e", `
    globalThis.fetch = async () => { throw new Error("no downloads in tests"); };
    const { startNode } = await import(${JSON.stringify(src)});
    const running = await startNode(${JSON.stringify(node)}, ${JSON.stringify({ hub, machineId: "devbox", name: "devbox", enrolled: true })}, undefined, false, { removedAgainMs: 300 });
    const code = await running.done;
    await running.stop();
    process.exit(code);
  `], { env: { HOME: home.dir, TMPDIR: home.dir, PATH: process.env.PATH! }, stdout: "ignore", stderr: "pipe" });
  const pid = Number(host.hostPid);
  cleanups.push(async () => {
    for (const p of [child.pid, left.pid, ...shared, pid]) if (alive(p)) process.kill(p, "SIGKILL");
    await child.exited;
    home.done();
  });
  return {
    child,
    running: () => ({ agent: alive(pid), background: alive(left.pid), shared: shared.map(alive) }),
    config: () => JSON.parse(readFileSync(join(node, "node.json"), "utf8")),
    work: () => readFileSync(join(repo, "unpushed.txt"), "utf8"),
  };
}

const REMOVED = removedReason("devbox");

onLinux("a removed computer asks once more, then stops its agents, keeps their files, and says how to join again", async () => {
  const hub = workspace(["welcome", REMOVED, REMOVED]);
  const at = await computer(hub.url);
  expect(at.running()).toEqual({ agent: true, background: true, shared: [true, true] });
  expect(await at.child.exited).toBe(0);
  expect(hub.hellos()).toBe(3);
  expect(at.running()).toEqual({ agent: false, background: false, shared: [false, false] });
  expect(at.work()).toBe("work\n");
  expect(at.config()).toMatchObject({ enrolled: false, removed: true });
  const said = await new Response(at.child.stderr).text();
  expect(said).toContain("stopped 1 agent here. Nothing was deleted");
  expect(said).toContain("devbox was removed from");
  expect(said).toContain("fleetd init --join");
}, 60_000);

onLinux("one wrong word that it was removed stops nothing", async () => {
  const hub = workspace([REMOVED, "welcome"]);
  const at = await computer(hub.url);
  await until("the node to ask again", () => hub.hellos() === 2);
  await Bun.sleep(1_000);
  expect(at.child.exitCode).toBeNull();
  expect(at.running()).toEqual({ agent: true, background: true, shared: [true, true] });
  expect(at.config()).toMatchObject({ enrolled: true });
}, 60_000);

onLinux("a computer refused for another reason leaves its agents running", async () => {
  const hub = workspace([notEnrolledReason("devbox")]);
  const at = await computer(hub.url);
  expect(await at.child.exited).toBe(1);
  expect(hub.hellos()).toBe(1);
  expect(at.running()).toEqual({ agent: true, background: true, shared: [true, true] });
  expect(at.config()).toMatchObject({ enrolled: true });
}, 60_000);
