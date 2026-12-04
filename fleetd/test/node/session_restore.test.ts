// A lead carried on on another computer: the workspace's copy of its session, taken from one node (`session_copy`),
// staged on another in pieces (`session_restore`: a piece sent twice does nothing, an offset past the staged end is
// refused, 0 starts over), and a launch with `restore` puts it where claude reads the new session's conversation, as
// that session's own, so claude starts with --resume. A launch with restore and nothing staged doesn't start a
// conversation afresh. Made-up values only.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { sessionFile } from "../../src/node/runner/claude.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { stagedPath } from "../../src/node/sessions/copy.ts";
import { CAPABILITIES } from "../../src/node/index.ts";
import { CAP_SESSION_RESTORE } from "../../src/shared/node_link.ts";
import { tempHome } from "../helpers.ts";

setDefaultTimeout(30_000);
const home = tempHome();
const OLD = "s-lead-devbox";
const MOVED = "s-lead-moved";
const TOKEN = "made-up-token-Hq4Zt8Lw1Vr6";

type Node = { service: SessionService; home: string; repo: string; calls: number };
const nodes: Node[] = [];

async function node(name: string, env: [string, string][] = []): Promise<Node> {
  const nodeHome = join(home.dir, name, "node");
  const repo = join(home.dir, name, "repo");
  mkdirSync(repo, { recursive: true });
  spawnSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
  const boxKey = loadOrCreateBoxKey(nodeHome);
  const service = await SessionService.start({
    home: nodeHome,
    claudeEnv: join(home.dir, name, "claude.env"),
    baseEnv: { HOME: join(home.dir, name), PATH: process.env.PATH ?? "/usr/bin:/bin", BUN_BIN: process.execPath },
    claudeBin: "/bin/true",
    fleetd: [join(import.meta.dir, "fake-host.sh")],
    retryScheduleMs: [50, 50, 50],
    idleReapMs: 60_000,
    boxKey,
  });
  service.attach(() => {});
  const n = { service, home: nodeHome, repo, calls: 0 };
  nodes.push(n);
  await ok(n, "project_upsert", { projectId: "p1", title: "p1", workspaceRoot: repo });
  const set = env.map(([k, v]) => ({ name: k, sealed: Buffer.from(boxKey.seal(Buffer.from(v))).toString("base64") }));
  if (set.length) await ok(n, "project_env", { projectId: "p1", set, remove: [] });
  return n;
}
const call = (n: Node, op: string, args: Record<string, unknown> = {}) => n.service.handle({ id: `c${++n.calls}`, call: { op, ...args } as never });
async function ok(n: Node, op: string, args: Record<string, unknown> = {}) {
  const reply = await call(n, op, args);
  if (!("ok" in reply.result)) throw new Error(`${op}: ${JSON.stringify(reply.result)}`);
  return reply.result.ok as Record<string, any>;
}
const until = async (what: string, fn: () => boolean) => {
  for (const end = Date.now() + 20_000; !fn(); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};
const launch = (n: Node, id: string, extra: Record<string, unknown> = {}) =>
  call(n, "launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "go on", runId: `${id}-r1`, role: "lead", ...extra });
const fileOf = (n: Node, id: string) => {
  const row = n.service.store.session(id)!;
  return sessionFile(row.local.configDir, row.local.cwd, id)!;
};
const record = (type: string, text: string) => `${JSON.stringify({ type, sessionId: OLD, message: { role: type, content: text } })}\n`;

let devbox: Node;
let moved: Node;

beforeAll(async () => {
  devbox = await node("devbox", [["DEPLOY_TOKEN", TOKEN]]);
  moved = await node("moved");
  const reply = await launch(devbox, OLD);
  if (!("ok" in reply.result)) throw new Error(JSON.stringify(reply.result));
  await until("the lead's first run", () => devbox.service.store.runs(OLD).some((r) => r.status === "completed"));
  // The conversation so far, as claude filed it on the machine; a value of the bot's printed by accident.
  mkdirSync(dirname(fileOf(devbox, OLD)), { recursive: true });
  writeFileSync(fileOf(devbox, OLD), record("user", "the release goes out Friday") + record("assistant", `noted; deployed with ${TOKEN}`) + record("user", "remember the 2pm cutoff"));
});

afterAll(async () => {
  for (const n of nodes) await n.service.stopAll();
  home.done();
});

test("the node lists that it takes session_restore", () => {
  expect(CAPABILITIES).toContain(CAP_SESSION_RESTORE);
});

test("a launch with restore and nothing staged doesn't start", async () => {
  expect((await launch(moved, "s-nothing", { restore: true })).result).toMatchObject({ err: { code: "invalid" } });
  expect(moved.service.store.session("s-nothing")).toBeUndefined();
});

test("a lead's copy staged on another node in pieces resumes there as the new session's own", async () => {
  const copy = await ok(devbox, "session_copy", { sessionId: OLD });
  const bytes = Buffer.from(copy.dataB64, "base64");
  expect(bytes.toString("utf8")).not.toContain(TOKEN);
  const cut = bytes.indexOf(0x0a) + 1;
  const [first, rest] = [bytes.subarray(0, cut), bytes.subarray(cut)];
  const restore = (offset: number, data: Uint8Array) => call(moved, "session_restore", { sessionId: MOVED, offset, dataB64: Buffer.from(data).toString("base64") });
  expect((await restore(0, first)).result).toEqual({ ok: { kind: "done" } });
  // A piece sent twice (a retried call) does nothing; one past the staged end is refused, saying what it holds.
  expect((await restore(0, first)).result).toEqual({ ok: { kind: "done" } });
  const gap = (await restore(cut + 5, rest)).result as { err: { code: string; message: string } };
  expect(gap.err.code).toBe("invalid");
  expect(gap.err.message).toContain(`holds ${cut} bytes`);
  expect((await restore(cut, rest)).result).toEqual({ ok: { kind: "done" } });
  expect((await restore(cut, rest)).result).toEqual({ ok: { kind: "done" } });
  expect(readFileSync(stagedPath(moved.home, MOVED))).toEqual(bytes);

  const reply = await launch(moved, MOVED, { restore: true, prompt: "what's the cutoff?" });
  expect(reply.result).toMatchObject({ ok: { kind: "launched" } });
  await until("the moved lead's first run", () => moved.service.store.runs(MOVED).some((r) => r.status === "completed"));
  // Claude resumed the conversation, filed as the new session's.
  const argv = JSON.parse(readFileSync(join(moved.home, "hosts", MOVED, "argv.json"), "utf8")) as string[];
  expect(argv[argv.indexOf("--resume") + 1]).toBe(MOVED);
  expect(argv).not.toContain("--session-id");
  const lines = readFileSync(fileOf(moved, MOVED), "utf8").trimEnd().split("\n").slice(0, 3).map((l) => JSON.parse(l));
  expect(lines.map((l) => l.sessionId)).toEqual([MOVED, MOVED, MOVED]);
  expect(lines.map((l) => l.message.content)).toEqual(["the release goes out Friday", "noted; deployed with ***DEPLOY_TOKEN***", "remember the 2pm cutoff"]);
  // The staged copy went with the launch, and one for a session that has started is refused.
  expect(existsSync(stagedPath(moved.home, MOVED))).toBe(false);
  expect((await restore(0, first)).result).toMatchObject({ err: { code: "invalid" } });
});

test("a session id a path can't hold is refused", async () => {
  expect((await call(moved, "session_restore", { sessionId: "../x", offset: 0, dataB64: "" })).result).toMatchObject({ err: { code: "invalid" } });
});
