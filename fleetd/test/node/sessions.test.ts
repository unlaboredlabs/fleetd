// The session service over a session host (test/node/fake-host.ts, the Rust `session-host`'s socket protocol):
// projects, launches in the root and a worktree, the machine and thread streams, a permission asked and answered,
// a stop that removes its worktree, and a session re-adopted from its host after the node restarted.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionService, type SessionConfig } from "../../src/node/sessions/index.ts";
import { scan } from "../../src/node/repos/index.ts";
import type { NodeFrame } from "../../src/node/wire.ts";
import { tempHome } from "../helpers.ts";

const home = tempHome();
const repo = join(home.dir, "repo");
const frames: NodeFrame[] = [];
let service: SessionService;
// How far the node's clock is ahead of the real one: a test moves it past a Monitor's time rather than wait that out.
let skew = 0;

const config = (): SessionConfig => ({
  home: join(home.dir, "node"),
  claudeEnv: join(home.dir, "claude.env"),
  baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin", BUN_BIN: process.execPath },
  claudeBin: "/bin/true",
  fleetd: [join(import.meta.dir, "fake-host.sh")],
  retryScheduleMs: [50, 50, 50],
  idleReapMs: 60_000,
  now: () => Date.now() + skew,
});

const git = (...args: string[]) => spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
let calls = 0;
const call = (op: string, args: Record<string, unknown> = {}) => service.handle({ id: `c${++calls}`, call: { op, ...args } as never });
const ok = async (op: string, args: Record<string, unknown> = {}) => {
  const reply = await call(op, args);
  if (!("ok" in reply.result)) throw new Error(`${op}: ${JSON.stringify(reply.result)}`);
  return reply.result.ok as Record<string, any>;
};
// Each launch starts a host process (sh, then bun), and a run goes through it: a loaded machine (CI, or a busy devbox)
// takes longer than bun's 5 s default.
setDefaultTimeout(30_000);
const until = async <T>(what: string, fn: () => T | undefined, ms = 20_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const got = fn();
    if (got !== undefined && got !== false) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
};
const summary = (id: string) => service.store.session(id)?.summary;

beforeAll(async () => {
  mkdirSync(repo, { recursive: true });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  service = await SessionService.start(config());
  service.attach((f) => frames.push(f));
});

afterAll(async () => {
  await service.stopAll();
  home.done();
});

test("a bot is upserted and a subscribe gets a snapshot, then live summaries", async () => {
  expect(await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo })).toEqual({ kind: "done" });
  await ok("subscribe", { caughtUp: true });
  const snapshot = frames.find((f) => f.t === "machine_event" && (f.event as { type: string }).type === "snapshot") as Record<string, any>;
  expect(snapshot.event.projects.map((p: { projectId: string }) => p.projectId)).toEqual(["p1"]);
  expect(frames.some((f) => (f.event as { type?: string })?.type === "caught_up")).toBe(true);
  const missing = await call("project_upsert", { projectId: "p2", title: "x", workspaceRoot: join(home.dir, "nope") });
  expect(missing.result).toMatchObject({ err: { code: "invalid" } });
});

test("a launch runs its first message through the host, and the thread streams it to a follower", async () => {
  const launched = await ok("launch", {
    sessionId: "s1",
    projectId: "p1",
    runtimeMode: "full-access",
    workspace: { type: "root" },
    prompt: "hello there",
    runId: "r1",
    role: "lead",
  });
  expect(launched.kind).toBe("launched");
  await until("the run to complete", () => summary("s1")?.latestRun?.status === "completed");
  expect(summary("s1")).toMatchObject({ status: "idle", latestAssistantTail: "ok: hello there", model: "claude-opus-5-5", effort: "high" });
  // A retried launch gets the session the first one made.
  expect((await ok("launch", { sessionId: "s1", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "x", runId: "r9" })).summary.sessionId).toBe("s1");
  frames.length = 0;
  await ok("follow", { sessionId: "s1" });
  const snap = frames.find((f) => f.t === "thread_event") as Record<string, any>;
  expect(snap.event.type).toBe("snapshot");
  expect(snap.event.messages.map((m: { text: string }) => m.text)).toEqual(["hello there", "ok: hello there"]);
  await ok("send", { sessionId: "s1", runId: "r2", text: "again" });
  await until("the second run", () => summary("s1")?.latestRun?.id === "r2" && summary("s1")?.latestRun?.status === "completed");
  const streamed = frames.filter((f) => f.t === "thread_event").map((f) => (f.event as { type: string }).type);
  expect(streamed).toContain("message");
  expect(streamed).toContain("run");
});

test("a follow again with `since` gets only what changed from then; one without it, the whole window", async () => {
  const snapshotOf = async (args: Record<string, unknown>) => {
    frames.length = 0;
    await ok("follow", { sessionId: "s1", ...args });
    return (frames.find((f) => f.t === "thread_event") as Record<string, any>).event;
  };
  const whole = await snapshotOf({});
  expect(whole.since).toBeUndefined();
  expect(whole.messages.length).toBeGreaterThanOrEqual(4);
  // From before every message: the same as the whole window, said to be from then.
  const all = await snapshotOf({ since: "2000-01-01T00:00:00.000Z" });
  expect(all).toMatchObject({ since: "2000-01-01T00:00:00.000Z" });
  expect(all.messages).toEqual(whole.messages);
  expect(all.items).toEqual(whole.items);
  expect(all.runs).toEqual(whole.runs);
  // From after them: nothing of the window but the summary, nothing running.
  const none = await snapshotOf({ since: "2999-01-01T00:00:00.000Z" });
  expect(none.messages).toEqual([]);
  expect(none.items).toEqual([]);
  expect(none.runs).toEqual([]);
  expect(none.summary.sessionId).toBe("s1");
});

test("a prompt under full access is answered by the node; one under approval waits for the hub's answer", async () => {
  await ok("send", { sessionId: "s1", runId: "r3", text: "ask: may I" });
  await until("the auto-answered run", () => summary("s1")?.latestRun?.id === "r3" && summary("s1")?.latestRun?.status === "completed");
  expect(service.store.item("s1", "perm-req-r3")).toMatchObject({ status: "completed", kind: { decision: { behavior: "allow" } } });
  await ok("launch", {
    sessionId: "s3",
    projectId: "p1",
    runtimeMode: "approval-required",
    workspace: { type: "root" },
    prompt: "ask: may I",
    runId: "a1",
  });
  const pending = await until("the prompt", () => summary("s3")?.pendingPermission);
  expect(summary("s3")?.status).toBe("waiting");
  // A message behind the waiting run is queued; one withdrawn before claude takes it in never runs.
  expect((await ok("send", { sessionId: "s3", runId: "a2", text: "behind" })).queued).toBe(true);
  expect((await ok("send", { sessionId: "s3", runId: "a3", text: "withdrawn" })).queued).toBe(true);
  expect(await ok("withdraw", { sessionId: "s3", runId: "a3" })).toEqual({ kind: "withdrawn", cancelled: true });
  expect(await ok("withdraw", { sessionId: "s3", runId: "a1" })).toEqual({ kind: "withdrawn", cancelled: false });
  const wrong = await call("answer", { sessionId: "s3", requestId: "nope", decision: { behavior: "allow" } });
  expect(wrong.result).toMatchObject({ err: { code: "not_found" } });
  await ok("answer", { sessionId: "s3", requestId: pending.requestId, decision: { behavior: "allow" } });
  await until("the answered run and the one behind it", () => summary("s3")?.latestRun?.id === "a2" && summary("s3")?.latestRun?.status === "completed");
  expect(service.store.runs("s3").find((r) => r.id === "a3")).toMatchObject({ status: "interrupted" });
  expect(service.store.item("s3", `perm-${pending.requestId}`)?.status).toBe("completed");
  expect(summary("s3")?.pendingPermission).toBeUndefined();
});

test("a message fleetd hands over mid-turn tells claude that the call it skipped was fleetd's, not a person's stop", async () => {
  // Seen live: a peer's agent_message reached a writer between two tool calls of one batch; claude skipped the second
  // with "The user doesn't want to take this action right now. STOP …" and the writer stopped to wait for a person.
  await ok("launch", { sessionId: "sb", projectId: "p1", runtimeMode: "approval-required", workspace: { type: "root" }, prompt: "ask: busy", runId: "b1" });
  const pending = await until("the prompt", () => summary("sb")?.pendingPermission);
  const note = "M1 · T2 writes to you: rebased, carry on";
  expect((await ok("send", { sessionId: "sb", runId: "b2", text: note, mode: "boundary" })).queued).toBe(true);
  await ok("answer", { sessionId: "sb", requestId: pending.requestId, decision: { behavior: "allow" } });
  await until("the handed-over run", () => summary("sb")?.latestRun?.id === "b2" && summary("sb")?.latestRun?.status === "completed");
  // The fake claude answers with the text it was sent.
  const said = service.store.message("sb", "msg-b2")?.text ?? "";
  expect(said.startsWith(`ok: ${note}`)).toBe(true);
  expect(said).toContain("The user doesn't want to take this action right now");
  expect(said).toContain("no person asked you to stop");
  // The chat keeps the message as it was sent; only claude reads the note.
  expect(service.store.message("sb", "b2")?.text).toBe(note);
  // A message that starts a turn of its own skipped nothing: it goes as it is.
  await ok("send", { sessionId: "sb", runId: "b3", text: note, mode: "boundary" });
  await until("the next turn", () => summary("sb")?.latestRun?.id === "b3" && summary("sb")?.latestRun?.status === "completed");
  expect(service.store.message("sb", "msg-b3")?.text).toBe(`ok: ${note}`);
});

test("a writer works in a worktree of its own, and its stop removes it once nothing would be lost", async () => {
  const launched = await ok("launch", {
    sessionId: "s2",
    projectId: "p1",
    runtimeMode: "full-access",
    workspace: { type: "worktree", baseRef: "main", branch: "fleetd/t1" },
    prompt: "write it",
    runId: "w1",
    role: "worker",
  });
  const path = launched.summary.worktreePath as string;
  expect(launched.summary.branch).toBe("fleetd/t1");
  expect(launched.base).toMatchObject({ ref: "main", error: { kind: "no_remote" } });
  expect(existsSync(path)).toBe(true);
  await until("the writer's run", () => summary("s2")?.latestRun?.status === "completed");
  expect((await ok("changes", { sessionId: "s2" })).paths).toEqual([]);
  await ok("stop", { sessionId: "s2", removeWorktree: true });
  expect(existsSync(path)).toBe(false);
  expect(summary("s2")?.worktreePath).toBeUndefined();
});

test("an agent's claude compacts at its window, told what to keep, with its brief back whole after it", async () => {
  await ok("launch", {
    sessionId: "s20",
    projectId: "p1",
    runtimeMode: "full-access",
    workspace: { type: "worktree", baseRef: "main", branch: "fleetd/t20" },
    prompt: "You are fleetd agent T20. Ship it.",
    runId: "c20",
    role: "worker",
  });
  await until("the agent's run", () => summary("s20")?.latestRun?.status === "completed");
  const settings = JSON.parse(readFileSync(join(home.dir, "node", "sessions", "s20", "settings.json"), "utf8"));
  expect(settings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("233000");
  expect(settings.env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe("5m");
  expect(settings.hooks.PreCompact[0].hooks[0].command).toContain("Next step:");
  expect(settings.hooks.SessionStart[0].matcher).toBe("compact");
  expect(settings.hooks.SessionStart[0].hooks[0].command).toContain("You are fleetd agent T20. Ship it.");
  await ok("stop", { sessionId: "s20", removeWorktree: true });
});

test("a worktree's setup runs before its agent starts, and the brief says what it did", async () => {
  const launch = (sessionId: string, runId: string, branch: string, plan: Record<string, unknown>) =>
    ok("launch", { sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "worktree", baseRef: "main", branch }, prompt: "brief", runId, role: "worker", setup: plan });
  const launched = await launch("s5", "u1", "fleetd/t5", { commands: ["echo made > made.txt", "echo second"], timeoutSec: 30 });
  await until("the run after setup", () => summary("s5")?.latestRun?.status === "completed");
  expect(readFileSync(join(launched.summary.worktreePath, "made.txt"), "utf8")).toBe("made\n");
  expect(service.store.item("s5", "setup-u1-0")).toMatchObject({ status: "completed", title: "Setup: echo made > made.txt", kind: { exitCode: 0 } });
  const brief = service.store.message("s5", "u1")!.text;
  expect(brief).toStartWith("brief\n\n## Setup\nSetup ran in this worktree before you started: `echo made > made.txt` (exited 0 after 0 s), `echo second`");
  expect(service.store.session("s5")?.local.setupPending).toBeUndefined();

  // A setup that fails still starts the agent, whose brief says what failed; an older hub's runAnyway: false is ignored.
  await launch("s6", "u2", "fleetd/t6", { commands: ["echo broke; exit 3", "echo never"], runAnyway: false });
  await until("the run after the failed setup", () => summary("s6")?.latestRun?.status === "completed");
  const told = service.store.message("s6", "u2")!.text;
  expect(told).toContain("Setup failed in this worktree before you started, and you were started anyway: `echo broke; exit 3` exited 3 after 0 s. Not run after it: `echo never`.");
  expect(told).toContain("broke");

  // With inputs, a worktree set up before with the same ones is not set up again.
  const plan = { commands: ["date >> runs.txt"], inputs: ["README.md"] };
  const first = await launch("s7", "u3", "fleetd/t7", plan);
  await until("the first setup", () => summary("s7")?.latestRun?.status === "completed");
  await ok("send", { sessionId: "s7", runId: "u4", text: "again" });
  await until("the second run", () => summary("s7")?.latestRun?.id === "u4" && summary("s7")?.latestRun?.status === "completed");
  expect(readFileSync(join(first.summary.worktreePath, "runs.txt"), "utf8").trim().split("\n")).toHaveLength(1);
});

test("files: attachments are written under .fleetd/attachments and found again by their hash", async () => {
  const rel = ".fleetd/attachments/W1/a.txt";
  await ok("put_file", { projectId: "p1", relPath: rel, dataB64: Buffer.from("hi").toString("base64") });
  const sha = new Bun.CryptoHasher("sha256").update("hi").digest("hex");
  expect((await ok("has_file", { projectId: "p1", relPath: rel, sha256: sha })).has).toBe(true);
  expect((await ok("read_file", { projectId: "p1", path: rel })).contents).toBe("hi");
  const outside = await call("put_file", { projectId: "p1", relPath: "../x", dataB64: "aGk=" });
  expect(outside.result).toMatchObject({ err: { code: "invalid" } });
  expect((await ok("list_files", { projectId: "p1", query: "", limit: 10 })).paths).toEqual([]);
});

test("windows, items, spans and the bot calls answer from the store and the checkout", async () => {
  frames.length = 0;
  await ok("subscribe", { after: 0, spansAfter: 0 });
  await ok("send", { sessionId: "s1", runId: "r5", text: "spans: please" });
  await until("the spans", () => frames.some((f) => f.t === "spans"));
  const spans = frames.find((f) => f.t === "spans") as Record<string, any>;
  expect(spans.spans.map((x: { key: string }) => x.key)).toEqual(["r5/1", "r5/2", "r5/3"]);
  service.spansAcked(spans.toRid, false);
  expect(service.store.spansAfter(0, 10)).toEqual([]);
  await until("the run", () => summary("s1")?.latestRun?.id === "r5" && summary("s1")?.latestRun?.status === "completed");
  // A cursor replays what came after it.
  frames.length = 0;
  await ok("subscribe", { after: service.store.latestSeq() - 1 });
  expect(frames.filter((f) => f.t === "machine_event")).toHaveLength(1);
  const item = service.store.newestItems("s3", 5)[0][0]!;
  expect((await ok("read_item", { sessionId: "s3", itemId: item.id })).item.id).toBe(item.id);
  const window = await ok("window", { sessionId: "s3", itemId: item.id, before: 2, after: 2 });
  expect(window.focus).toBeDefined();
  expect((await call("read_item", { sessionId: "s3", itemId: "nope" })).result).toMatchObject({ err: { code: "not_found" } });
  await ok("release", { sessionId: "s1" });
  expect((await ok("default_branch", { projectId: "p1" })).branch).toBe("main");
  const worktrees = (await ok("project_worktrees", { projectId: "p1" })).worktrees as { sessionId: string; branch: string; uncommitted: boolean }[];
  // s5's setup left made.txt, which git doesn't track: it holds work.
  expect(worktrees.find((w) => w.sessionId === "s5")).toMatchObject({ branch: "fleetd/t5", uncommitted: true });
  // Each worktree keeps its own answer, though git reads them all at once.
  expect(worktrees.map((w) => [w.sessionId, w.uncommitted])).toEqual([
    ["s5", true],
    ["s6", false],
    ["s7", true],
  ]);
  const made = join(home.dir, "made");
  expect(await ok("folder_make", { path: made, gitInit: true })).toEqual({ kind: "folder", path: made });
  expect(existsSync(join(made, ".git"))).toBe(true);
  // With an empty first commit, so a writer has a branch to start from.
  expect(spawnSync("git", ["-C", made, "rev-list", "--count", "HEAD"]).stdout.toString().trim()).toBe("1");
  expect((await call("folder_make", { path: repo })).result).toMatchObject({ err: { message: expect.stringContaining("folder not empty: ") } });
  expect((await ok("repo_inspect", { path: repo })).defaultBranch).toBe("main");
  // repo_scan reads the user's home: here, the test's own.
  mkdirSync(join(home.dir, "src"), { recursive: true });
  spawnSync("git", ["init", "-q", join(home.dir, "src", "one")]);
  expect(scan(home.dir)).toEqual({ cloneRoot: join(home.dir, "src"), repos: [{ path: join(home.dir, "src", "one") }] });
  expect(await ok("project_env", { projectId: "p1", set: [{ name: "PLAIN", value: "1" }], remove: [] })).toEqual({ kind: "project_env", secrets: [] });
  expect((await call("project_env", { projectId: "p1", set: [{ name: "CLAUDE_X", value: "1" }], remove: [] })).result).toMatchObject({ err: { code: "invalid" } });
  await ok("project_upsert", { projectId: "p9", title: "copy", workspaceRoot: made });
  await ok("project_env_copy", { from: "p1", to: "p9" });
  expect(await ok("order_env_drop", { projectId: "p1", orderId: "W1" })).toEqual({ kind: "done" });
});

test("a run that failed on the network is retried by the node under a fresh uuid, and completes as the same run", async () => {
  await ok("send", { sessionId: "s1", runId: "r6", text: "flaky: once" });
  await until("the retried run", () => summary("s1")?.latestRun?.id === "r6" && summary("s1")?.latestRun?.status === "completed");
  expect(service.store.item("s1", "node-retry-r6-1")).toMatchObject({ kind: { type: "node_retry", attempt: 1, of: 3, reason: { class: "network" } } });
  expect(service.store.runs("s1").filter((r) => r.id === "r6")).toHaveLength(1);
});

test("a model claude refuses falls back to the profile's own, once, and the session says so", async () => {
  await ok("launch", {
    sessionId: "s4",
    projectId: "p1",
    runtimeMode: "full-access",
    workspace: { type: "root" },
    prompt: "refuse-model: hi",
    runId: "m1",
    profile: "high",
    model: "claude-nonesuch-1",
    effort: "high",
  });
  await until("the run on the fallback model", () => summary("s4")?.latestRun?.status === "completed", 10_000);
  expect(summary("s4")).toMatchObject({ model: "claude-opus-5-5", modelRefused: "claude-nonesuch-1" });
});

test("a run Claude refused for its sign-in ends its claude, so the next turn starts one that reads the account again", async () => {
  // A token that expired or was revoked (W756 W10): the claude that holds it goes, so a reconnected account is what the
  // next start runs on, and nothing wakes it meanwhile.
  await ok("send", { sessionId: "s1", runId: "ra1", text: "auth: hello" });
  await until("the refused run", () => summary("s1")?.latestRun?.id === "ra1" && summary("s1")?.latestRun?.status === "failed");
  await until("its claude gone", () => service.store.session("s1")?.local.pid === undefined);
  await ok("send", { sessionId: "s1", runId: "ra2", text: "hello again" });
  await until("the next turn, in a new claude", () => summary("s1")?.latestRun?.id === "ra2" && summary("s1")?.latestRun?.status === "completed");
});

test("a turn the model declined ends its claude, so the next message is answered by one that resumes without it", async () => {
  // The claude that took the refusal holds the refused request and sends it again with every later message; a new one
  // resumes the conversation after its host took that turn out (runner/host/refused.ts).
  await ok("send", { sessionId: "s1", runId: "rd1", text: "declined: tell me how you think" });
  await until("the declined run", () => summary("s1")?.latestRun?.id === "rd1" && summary("s1")?.latestRun?.status === "failed");
  expect(service.store.runs("s1").find((r) => r.id === "rd1")?.failure).toMatchObject({ class: "refused" });
  expect(service.store.item("s1", "node-retry-rd1-1")).toBeUndefined();
  await until("its claude gone", () => service.store.session("s1")?.local.pid === undefined);
  await ok("send", { sessionId: "s1", runId: "rd2", text: "hello again" });
  await until("the next message answered", () => summary("s1")?.latestRun?.id === "rd2" && summary("s1")?.latestRun?.status === "completed");
});

test("a tagged send's receipts follow claude's frames: delivered as a turn, then acknowledged by its reply", async () => {
  frames.length = 0;
  await ok("subscribe", { after: service.store.latestSeq() });
  await ok("send", { sessionId: "s1", runId: "r7", text: "steer me", steer: { id: "S1", riders: ["S0"] } });
  await until("both acknowledgements", () => frames.filter((f) => (f.event as { stage?: string })?.stage === "acknowledged").length === 2);
  const receipts = frames.filter((f) => (f.event as { type?: string })?.type === "steer").map((f) => f.event as Record<string, unknown>);
  expect(receipts.filter((r) => r.steerId === "S1").map((r) => r.stage)).toEqual(["delivered", "acknowledged"]);
  expect(receipts.find((r) => r.steerId === "S1" && r.stage === "delivered")).toMatchObject({ how: "turn", runId: "r7", sessionId: "s1" });
  expect(receipts.find((r) => r.steerId === "S1" && r.stage === "acknowledged")).toMatchObject({ excerpt: "ok: steer me", messageId: "msg-r7" });
});

test("a run whose stream went quiet across a sleep is interrupted after the wake and resumed by the node's retry", async () => {
  await ok("send", { sessionId: "s1", runId: "r8", text: "hang: until woken" });
  await until("the run to start", () => summary("s1")?.latestRun?.status === "running");
  await Bun.sleep(20);
  service.woke(0);
  await until("the run resumed after the wake", () => summary("s1")?.latestRun?.id === "r8" && summary("s1")?.latestRun?.status === "completed");
  expect(service.store.item("s1", "node-retry-r8-1")).toMatchObject({ kind: { reason: { class: "network" } } });
});

test("a Monitor that dies with its claude wakes the session once to say so", async () => {
  await ok("send", { sessionId: "s1", runId: "r9", text: "monitor: wait for ci" });
  const ended: string[] = [];
  service.onItemEnded = (session, item) => ended.push(`${session}/${item.id}`);
  await until("the armed Monitor", () => service.store.session("s1")?.local.monitors?.length === 1);
  expect(ended).toEqual(["s1/mon-r9"]);
  // The hub reads its deadline off the summary: an order whose finished agent it may still wake stays open.
  const armedUntil = service.store.session("s1")!.local.monitors![0]!.untilMs;
  expect(summary("s1")?.watchingUntil).toBe(new Date(armedUntil).toISOString());
  expect(summary("s1")?.watching).toEqual(["ci"]);
  await until("the run", () => summary("s1")?.latestRun?.id === "r9" && summary("s1")?.latestRun?.status === "completed");
  // Its claude dies while it waits.
  process.kill(service.store.session("s1")!.local.pid!, "SIGKILL");
  const woken = await until("the wake", () => service.store.runs("s1").find((r) => r.id.startsWith("s1-monitor-lost-") && r.status === "completed"));
  expect(service.store.message("s1", woken.id)?.text).toBe(
    'Your Monitor "ci" was lost when your claude process exited. Check what you were waiting for again, and arm a new Monitor if you still need to wait.',
  );
  expect(service.store.session("s1")?.local.monitors).toBeUndefined();
  expect(summary("s1")?.watchingUntil).toBeUndefined();
});

test("a turn after a Monitor's time ran out has told the agent: the claude's later death wakes nobody for it", async () => {
  const lostRuns = () => service.store.runs("s1").filter((r) => r.id.includes("-monitor-lost-")).length;
  const before = lostRuns();
  // A Monitor of 10 minutes: kept past the turn that armed it. With the node's clock past its time, the next turn
  // carries claude's notice that it ran out.
  await ok("send", { sessionId: "s1", runId: "r9b", text: "monitor: wait for ci" });
  await until("the run", () => summary("s1")?.latestRun?.id === "r9b" && summary("s1")?.latestRun?.status === "completed");
  expect(service.store.session("s1")?.local.monitors?.length).toBe(1);
  skew = 11 * 60_000;
  try {
    await ok("send", { sessionId: "s1", runId: "r9c", text: "next" });
    await until("the next run", () => summary("s1")?.latestRun?.id === "r9c" && summary("s1")?.latestRun?.status === "completed");
    expect(service.store.session("s1")?.local.monitors).toBeUndefined();
    expect(summary("s1")?.watchingUntil).toBeUndefined();
    const pid = service.store.session("s1")!.local.pid!;
    process.kill(pid, "SIGKILL");
    // The exit decides its wake as it clears the pid: a wake for it would be a run already.
    await until("the exit", () => service.store.session("s1")?.local.pid === undefined || undefined);
    expect(lostRuns()).toBe(before);
  } finally {
    skew = 0;
  }
});

/** T4888 and T4830 on 2026-11-22: a check already done made each one's Monitor end within a second, while the agent
 * wrote its last answer. The turn ended with the notice still queued in claude, the task's end closed claude as its
 * own turn for the notice began, and nothing woke the agent again. */
test("a Monitor that ends while the turn's last answer is written survives the task's end, and its notice's turn runs", async () => {
  await ok("launch", { sessionId: "s-late", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "monitor-late: wait for the check", runId: "rl1", role: "lead" });
  await until("the turn", () => summary("s-late")?.latestRun?.id === "rl1" && summary("s-late")?.latestRun?.status === "completed");
  // Kept till its notice's turn starts: the hub still counts the agent as waiting on it.
  expect(service.store.session("s-late")?.local.monitors).toMatchObject([{ id: "mon-rl1", ended: true }]);
  expect(summary("s-late")?.watching).toEqual(["check"]);
  // The task ended with that turn: the hub has the node close its agent unless it may still go on by itself.
  const pid = service.store.session("s-late")!.local.pid;
  expect(await ok("stop", { sessionId: "s-late", idle: true })).toEqual({ kind: "done" });
  await until("the notice's own turn", () => service.store.runs("s-late").find((r) => r.id === "woke-rl1" && r.status === "completed"));
  expect(service.store.session("s-late")?.local.pid).toBe(pid);
  expect(service.store.session("s-late")?.local.monitors).toBeUndefined();
  expect(summary("s-late")?.watchingUntil).toBeUndefined();
  await ok("stop", { sessionId: "s-late" });
});

test("a session whose host ran on through a node restart is re-adopted and keeps going", async () => {
  const pid = service.store.session("s1")?.local.pid;
  await service.shutdown();
  service = await SessionService.start(config());
  service.attach((f) => frames.push(f));
  expect(service.store.session("s1")?.local.pid).toBe(pid);
  await ok("send", { sessionId: "s1", runId: "r4", text: "after the restart" });
  await until("the run after the restart", () => summary("s1")?.latestRun?.id === "r4" && summary("s1")?.latestRun?.status === "completed");
  // Nothing was applied twice: each run's message is stored once.
  const [messages] = service.store.newestMessages("s1", 50);
  expect(messages.filter((m) => m.text === "ok: hello there")).toHaveLength(1);
});

test("an interrupt with no process closes the run, and a stop ends the session's process", async () => {
  await ok("stop", { sessionId: "s1" });
  expect(service.store.session("s1")?.local.pid).toBeUndefined();
  expect(await ok("interrupt", { sessionId: "s1" })).toEqual({ kind: "done" });
  await ok("project_remove", { projectId: "p9", erase: true });
  expect(service.store.project("p9")).toBeUndefined();
  const unknown = await call("bogus_op");
  expect(unknown.result).toMatchObject({ err: { code: "runner_unavailable" } });
});

test("a lead's launch tells the screens, and what its browsers filled is masked in what it reports", async () => {
  const launched: string[] = [];
  const filled: [string, string][] = [];
  service.screens = {
    launched: (thread, role, projectId) => void launched.push(`${thread} ${role} ${projectId}`),
    filledSince: (_thread, known) => (filled.length > known ? [...filled] : undefined),
    holdsScreen: () => false,
    forgetSignins: async () => {},
  };
  try {
    filled.push(["op://Team/Shop/password", "Sekr3t-Value-99"]);
    await ok("launch", { sessionId: "s-filled", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "typed Sekr3t-Value-99", runId: "rf1", role: "lead" });
    await until("the run to complete", () => summary("s-filled")?.latestRun?.status === "completed");
    expect(launched).toEqual(["s-filled lead p1"]);
    expect(summary("s-filled")?.latestAssistantTail).toBe("ok: typed ***op://Team/Shop/password***");
  } finally {
    service.screens = undefined;
  }
});

test("a run whose hosted sandbox doesn't come up fails as `sandbox`, and its message reaches claude at the next start", async () => {
  // On a Claude account (the machine's own login never goes to a box), on a machine that makes no boxes.
  const other = await SessionService.start({ ...config(), home: join(home.dir, "node-hosted"), baseEnv: { ...config().baseEnv, ANTHROPIC_AUTH_TOKEN: "tok-x" } });
  let n = 0;
  const go = (op: string, args: Record<string, unknown>) => other.handle({ id: `h${++n}`, call: { op, ...args } as never });
  const failedRun = (session: string, run: string) => until(`${run} to fail`, () => other.store.runs(session).find((r) => r.id === run && r.status === "failed"));
  const completed = (session: string, run: string) => until(`${run} to complete`, () => other.store.runs(session).find((r) => r.id === run && r.status === "completed"));
  try {
    expect((await go("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo })).result).toMatchObject({ ok: { kind: "done" } });
    // The first launch: its brief never reached claude. The recovery's resume, on this machine, brings it.
    await go("launch", { sessionId: "s-boxed", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "the brief", runId: "rb1", place: "boat", size: { cpu: 4, memGb: 8 } });
    const run = await failedRun("s-boxed", "rb1");
    // The bot's picked size goes with its place, kept for the session's next start.
    expect(other.store.session("s-boxed")?.local.size).toEqual({ cpu: 4, memGb: 8 });
    expect(run.failure?.class).toBe("sandbox");
    expect(run.failure?.message).toContain("no hosted sandbox came up at fleetd's computers");
    await go("send", { sessionId: "s-boxed", runId: "rb2", text: "the note", place: "local" });
    await completed("s-boxed", "rb2");
    expect(other.store.session("s-boxed")?.local.size).toBeUndefined();
    expect(other.store.session("s-boxed")?.summary.latestAssistantTail).toBe("ok: the brief\n\nthe note");
    // A continued run (a lead's message to an agent whose claude has gone) whose box doesn't come up: the message
    // isn't lost, it goes with the resume in the same thread.
    await go("stop", { sessionId: "s-boxed" });
    await go("send", { sessionId: "s-boxed", runId: "rb3", text: "the lead's message", place: "boat", size: { cpu: 8, memGb: 16 } });
    expect((await failedRun("s-boxed", "rb3")).failure?.class).toBe("sandbox");
    expect(other.store.session("s-boxed")?.local.size).toEqual({ cpu: 8, memGb: 16 });
    await go("send", { sessionId: "s-boxed", runId: "rb4", text: "the note again", place: "local" });
    await completed("s-boxed", "rb4");
    expect(other.store.session("s-boxed")?.summary.latestAssistantTail).toBe("ok: the lead's message\n\nthe note again");
    expect(other.store.session("s-boxed")?.local.unsent).toBeUndefined();
  } finally {
    await other.stopAll();
  }
});

test("a launch started ahead starts claude with no run; its prompt goes in with the first send, to that same claude", async () => {
  const ahead = { projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, role: "lead", ahead: true };
  await ok("launch", { ...ahead, sessionId: "s-ahead", prompt: "the start text", runId: "ra0" });
  const pid = await until("claude to start", () => service.store.session("s-ahead")?.local.pid);
  // Nothing ran: no run, no message, the session idle; the prompt waits for the first send.
  expect(service.store.runs("s-ahead")).toEqual([]);
  expect(summary("s-ahead")).toMatchObject({ status: "idle" });
  expect(service.store.session("s-ahead")?.local.unsent).toEqual(["the start text"]);
  await ok("send", { sessionId: "s-ahead", runId: "ra1", text: "hello" });
  await until("the first send", () => summary("s-ahead")?.latestRun?.status === "completed");
  expect(summary("s-ahead")?.latestAssistantTail).toBe("ok: the start text\n\nhello");
  expect(service.store.runs("s-ahead").map((r) => r.id)).toEqual(["ra1"]);
  expect(service.store.session("s-ahead")?.local.pid).toBe(pid);
  expect(service.store.session("s-ahead")?.local.unsent).toBeUndefined();
  // A send while its claude is still starting goes in after that start, into it: never lost, never a second claude.
  await ok("launch", { ...ahead, sessionId: "s-ahead2", prompt: "the start text", runId: "rb0" });
  await ok("send", { sessionId: "s-ahead2", runId: "rb1", text: "quick" });
  await until("the send", () => summary("s-ahead2")?.latestRun?.status === "completed");
  expect(summary("s-ahead2")?.latestAssistantTail).toBe("ok: the start text\n\nquick");
  expect(service.store.runs("s-ahead2").map((r) => r.id)).toEqual(["rb1"]);
});

test("a launch started ahead whose claude can't start says nothing; its first send starts it as any first send", async () => {
  const other = await SessionService.start({ ...config(), home: join(home.dir, "node-ahead"), fleetd: [join(home.dir, "no-such-fleetd")] });
  let n = 0;
  const go = (op: string, args: Record<string, unknown>) => other.handle({ id: `a${++n}`, call: { op, ...args } as never });
  try {
    await go("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
    const launched = await go("launch", { sessionId: "s-quiet", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "the start text", runId: "rq0", role: "lead", ahead: true });
    expect(launched.result).toMatchObject({ ok: { kind: "launched" } });
    await Bun.sleep(300);
    expect(other.store.runs("s-quiet")).toEqual([]);
    expect(other.store.session("s-quiet")?.summary.status).toBe("idle");
    // The first send fails as it would have, with the same words, and the start text is kept for the next.
    await go("send", { sessionId: "s-quiet", runId: "rq1", text: "hello" });
    const failed = await until("the send to fail", () => other.store.runs("s-quiet").find((r) => r.id === "rq1" && r.status === "failed"));
    expect(failed.failure?.message).toContain("could not start");
    expect(other.store.session("s-quiet")?.local.unsent).toEqual(["the start text"]);
  } finally {
    await other.stopAll();
  }
});

test("a bot with hundreds of agents' sessions answers its delete at once; its sessions are forgotten with it", async () => {
  await ok("project_upsert", { projectId: "p-many", title: "many", workspaceRoot: repo });
  const like = service.store.session("s1")!;
  for (let i = 0; i < 600; i++) {
    const sessionId = `many-${i}`;
    service.store.commit(
      { ...like, summary: { ...like.summary, sessionId, projectId: "p-many" }, local: { ...like.local, role: "worker", pid: undefined } } as typeof like,
      [],
      false,
    );
  }
  expect(service.store.sessions().filter((r) => r.summary.projectId === "p-many")).toHaveLength(600);
  const started = Date.now();
  expect(await ok("project_remove", { projectId: "p-many", erase: true })).toEqual({ kind: "done" });
  // Well inside the hub's wait (70 s), however many sessions it had: what each left running ends after the answer.
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(service.store.project("p-many")).toBeUndefined();
  expect(service.store.sessions().filter((r) => r.summary.projectId === "p-many")).toEqual([]);
});
