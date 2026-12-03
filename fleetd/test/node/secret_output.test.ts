// A command that prints a session's secret by accident: whole, or line by line as `env | cut -d= -f1` prints a
// multi-line value (a PEM key's body lines, the last one cut at its `=` padding). The node's stored transcript, the
// agent's chat text, a call it posts, a screen recording's action log and claude's own conversation file (once its
// claude exits) show only the marker, and the session resumes from that file as before. Live text streamed in small
// pieces leaks none of it either, nor a private key the session doesn't hold. Made-up values only.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { appendAction, Scrub, Steps } from "../../src/node/browser/record.ts";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";

setDefaultTimeout(30_000);
const home = tempHome();
const nodeHome = join(home.dir, "node");
const repo = join(home.dir, "repo");
const boxKey = loadOrCreateBoxKey(nodeHome);
const sealed = (value: string) => Buffer.from(boxKey.seal(Buffer.from(value))).toString("base64");
let service: SessionService;
let calls = 0;
const ok = async (op: string, args: Record<string, unknown> = {}) => {
  const reply = await service.handle({ id: `c${++calls}`, call: { op, ...args } as never });
  if (!("ok" in reply.result)) throw new Error(`${op}: ${JSON.stringify(reply.result)}`);
  return reply.result.ok as Record<string, any>;
};
const until = async (what: string, fn: () => boolean) => {
  for (const end = Date.now() + 20_000; !fn(); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};

const TOKEN = "made-up-token-Qx7Lw2Vb9Rt4";
// A made-up key: base64 of filler text, armored as a PEM private key, its last line ending in `=` padding.
const BODY = Buffer.from("not a real key, only filler for a test of fleetd's masking: ".repeat(7) + "end.").toString("base64");
const KEY = ["-----BEGIN PRIVATE KEY-----", ...(BODY.match(/.{1,64}/g) ?? []), "-----END PRIVATE KEY-----"].join("\n");
const BODY_LINES = KEY.split("\n").slice(1, -1);
// Another made-up key the session doesn't hold as a secret (a plain variable): masked only by its shape.
const OTHER_BODY = Buffer.from("some other filler, also not a key at all, for the same test: ".repeat(5)).toString("base64").match(/.{1,64}/g)!;
const OTHER_KEY = ["-----BEGIN RSA PRIVATE KEY-----", ...OTHER_BODY, "-----END RSA PRIVATE KEY-----"].join("\n");

/** Whether `text` holds any of the made-up values, or a piece of one. */
const leaks = (text: string) =>
  [TOKEN, ...BODY_LINES, ...BODY_LINES.map((l) => l.replace(/=+$/, "")), ...OTHER_BODY.map((l) => l.slice(0, 24))].filter((v) => text.includes(v));

/** Any piece of a made-up value long enough to mask (MIN_FRAGMENT characters) that `text` shows. */
const pieceLeaks = (text: string) =>
  [TOKEN, ...BODY_LINES.map((l) => l.replace(/=+$/, ""))].flatMap((v) => Array.from({ length: v.length - 15 }, (_, i) => v.slice(i, i + 16))).filter((p) => text.includes(p));

beforeAll(async () => {
  expect(BODY_LINES.length).toBeGreaterThan(3);
  expect(BODY_LINES.at(-1)).toMatch(/=$/);
  mkdirSync(repo, { recursive: true });
  spawnSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
  service = await SessionService.start({
    home: nodeHome,
    claudeEnv: join(home.dir, "claude.env"),
    baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin", BUN_BIN: process.execPath },
    claudeBin: "/bin/true",
    fleetd: [join(import.meta.dir, "fake-host.sh")],
    retryScheduleMs: [50, 50, 50],
    idleReapMs: 60_000,
    boxKey,
  });
  await ok("project_upsert", { projectId: "p1", title: "p1", workspaceRoot: repo });
  await ok("project_env", { projectId: "p1", set: [{ name: "DEPLOY_TOKEN", sealed: sealed(TOKEN) }, { name: "APP_KEY", sealed: sealed(KEY) }, { name: "OTHER_KEY", value: OTHER_KEY }], remove: [] });
});

afterAll(async () => {
  await service.stopAll();
  home.done();
});

test("a command printing a secret, whole and line by line, leaves only the marker in the transcript, chat, recording and claude's file", async () => {
  await ok("launch", { sessionId: "s1", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "print:DEPLOY_TOKEN", runId: "r1" });
  await until("the first run", () => service.store.session("s1")?.summary.latestRun?.status === "completed");
  await ok("send", { sessionId: "s1", runId: "r2", text: "print:APP_KEY" });
  await until("the second run", () => service.store.session("s1")?.summary.latestRun?.id === "r2" && service.store.session("s1")?.summary.latestRun?.status === "completed");

  // The transcript the node keeps (and streams to the hub): each command's output, masked by name.
  const [items] = service.store.newestItems("s1", 50);
  const outputs = items.flatMap((i) => (i.kind.type === "command" ? [i.kind.output ?? ""] : []));
  expect(outputs).toHaveLength(2);
  expect(outputs[0]).toBe("***DEPLOY_TOKEN***\nDEPLOY_TOKEN\n");
  expect(outputs[1]!.split("\n").slice(0, 2)).toEqual(["***APP_KEY***", "APP_KEY"]);
  for (const line of outputs[1]!.split("\n").slice(2, 2 + BODY_LINES.length)) expect(line).toBe("***APP_KEY***");
  expect(outputs[1]).toContain("-----END PRIVATE KEY-----");
  // The agent's chat text, and what it posts to the hub (a lead channel's call masks with the same masker).
  const [messages] = service.store.newestMessages("s1", 50);
  const said = messages.map((m) => m.text).join("\n");
  expect(said).toContain("***APP_KEY***");
  expect(JSON.stringify(service.maskFor("s1").value({ op: "agent_message", text: `it printed ${KEY} and ${TOKEN}` }))).toBe(
    JSON.stringify({ op: "agent_message", text: "it printed ***APP_KEY*** and ***DEPLOY_TOKEN***" }),
  );
  // A screen's recording: its action log, scrubbed with the session's secrets.
  const dir = join(home.dir, "recording");
  appendAction(dir, { seq: 1, at: new Date(0).toISOString(), offsetMs: 0, tool: "eval", args: {}, ok: true, result: outputs.join("") + KEY, durationMs: 1 } as never, new Scrub(service.secretsFor("s1")), new Steps(), "s1");
  const log = readFileSync(join(dir, "actions.jsonl"), "utf8");
  expect(log).toContain("***APP_KEY***");
  for (const text of [JSON.stringify(items), JSON.stringify(service.store.session("s1")?.summary), said, log]) expect(leaks(text)).toEqual([]);

  // Claude's own conversation file holds what it printed until its claude exits; then only the marker.
  const file = join(home.dir, ".claude", "projects", realpathSync(repo).replace(/[^A-Za-z0-9]/g, "-"), "s1.jsonl");
  expect(leaks(readFileSync(file, "utf8")).length).toBeGreaterThan(0);
  await ok("stop", { sessionId: "s1" });
  const scrubbed = readFileSync(file, "utf8");
  expect(leaks(scrubbed)).toEqual([]);
  const lines = scrubbed.trimEnd().split("\n").map((l) => JSON.parse(l));
  expect(lines).toHaveLength(4);
  expect(lines[3].message.content[0].content).toContain("***APP_KEY***\nAPP_KEY\n***APP_KEY***");

  // The session resumes from it.
  await ok("send", { sessionId: "s1", runId: "r3", text: "after the scrub" });
  await until("the resumed run", () => service.store.session("s1")?.summary.latestRun?.id === "r3" && service.store.session("s1")?.summary.latestRun?.status === "completed");
  const argv = JSON.parse(readFileSync(join(nodeHome, "hosts", "s1", "argv.json"), "utf8")) as string[];
  expect(argv[argv.indexOf("--resume") + 1]).toBe("s1");
});

test("live text streamed in pieces shows no secret and no private key, even one the session doesn't hold", async () => {
  const frames: Record<string, any>[] = [];
  service.attach((f) => frames.push(f as never));
  await ok("launch", { sessionId: "s2", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hello", runId: "q1" });
  await until("the first run", () => service.store.session("s2")?.summary.latestRun?.status === "completed");
  await ok("follow", { sessionId: "s2" });
  await ok("send", { sessionId: "s2", runId: "q2", text: "stream:APP_KEY,OTHER_KEY,DEPLOY_TOKEN" });
  await until("the streamed run", () => service.store.session("s2")?.summary.latestRun?.id === "q2" && service.store.session("s2")?.summary.latestRun?.status === "completed");
  // The reply as it is kept, masked.
  const said = "APP_KEY is ***APP_KEY*** there\nOTHER_KEY is [secret hidden] there\nDEPLOY_TOKEN is ***DEPLOY_TOKEN*** there";
  const [messages] = service.store.newestMessages("s2", 50);
  expect(messages.map((m) => m.text)).toContain(said);
  expect(leaks(messages.map((m) => m.text).join("\n"))).toEqual([]);
  // Live text goes out at most once per DELTA_EVERY_MS, and the reply replaces what is still held when it comes: how
  // far it got depends on the machine's speed. However far, it shows no secret, and it is the start of the reply as
  // kept (masking it piece by piece cut nothing in two).
  const live = frames.filter((f) => f.t === "thread_event" && f.sessionId === "s2" && f.event.type === "delta").map((f) => f.event.append as string);
  expect(live.length).toBeGreaterThan(0);
  const shown = live.join("");
  expect(leaks(shown)).toEqual([]);
  expect(said.startsWith(shown)).toBe(true);
});

test("a command printing only pieces of a secret's lines, as `cut -c` does, leaves only the marker in the transcript, result, recording and claude's file", async () => {
  await ok("launch", { sessionId: "s3", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "pieces:APP_KEY", runId: "p1" });
  await until("the first run", () => service.store.session("s3")?.summary.latestRun?.status === "completed");
  await ok("send", { sessionId: "s3", runId: "p2", text: "pieces:DEPLOY_TOKEN" });
  await until("the second run", () => service.store.session("s3")?.summary.latestRun?.id === "p2" && service.store.session("s3")?.summary.latestRun?.status === "completed");

  const [items] = service.store.newestItems("s3", 50);
  const outputs = items.flatMap((i) => (i.kind.type === "command" ? [i.kind.output ?? ""] : []));
  expect(outputs).toHaveLength(2);
  // `cut -c1-40` of the key's lines: its name and header as they are, each body line's piece a marker.
  const keyLines = outputs[0]!.split("\n");
  expect(keyLines[0]).toBe("APP_KEY=-----BEGIN PRIVATE KEY-----");
  for (const line of keyLines.slice(1, BODY_LINES.length)) expect(line).toBe("***APP_KEY***");
  expect(outputs[1]).toBe("DEPLOY_TOKEN=***DEPLOY_TOKEN***\nEN=***DEPLOY_TOKEN***\nDEPLOY_TOKEN=***DEPLOY_TOKEN***\n");
  // The chat, the run's result as the session keeps it, a recording's action log and, once claude exits, its file.
  const [messages] = service.store.newestMessages("s3", 50);
  const said = messages.map((m) => m.text).join("\n");
  expect(said).toContain("***APP_KEY***");
  const dir = join(home.dir, "recording-pieces");
  appendAction(dir, { seq: 1, at: new Date(0).toISOString(), offsetMs: 0, tool: "eval", args: {}, ok: true, result: outputs.join(""), durationMs: 1 } as never, new Scrub(service.secretsFor("s3")), new Steps(), "s3");
  const log = readFileSync(join(dir, "actions.jsonl"), "utf8");
  const file = join(home.dir, ".claude", "projects", realpathSync(repo).replace(/[^A-Za-z0-9]/g, "-"), "s3.jsonl");
  expect(pieceLeaks(readFileSync(file, "utf8")).length).toBeGreaterThan(0);
  await ok("stop", { sessionId: "s3" });
  for (const text of [JSON.stringify(items), JSON.stringify(service.store.session("s3")?.summary), said, log, readFileSync(file, "utf8")]) expect(pieceLeaks(text)).toEqual([]);
});
