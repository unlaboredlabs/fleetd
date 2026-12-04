// A lead's Claude session as the workspace copies it after each turn (`session_copy`): claude's own file of it up to its
// last whole line, the session's secrets and any well-known key masked, only what is new once the workspace holds the
// start, and all of it again when an earlier line changed (a scrub). An agent's session isn't copied, and an unknown one
// is not_found. Made-up values only.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { sessionFile } from "../../src/node/runner/claude.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { scrubTranscript } from "../../src/node/sessions/scrub.ts";
import { CAPABILITIES } from "../../src/node/index.ts";
import { CAP_SESSION_COPY } from "../../src/shared/node_link.ts";
import { KEY_HIDDEN } from "../../src/shared/session_copy.ts";
import { tempHome } from "../helpers.ts";

setDefaultTimeout(30_000);
const home = tempHome();
const nodeHome = join(home.dir, "node");
const repo = join(home.dir, "repo");
const boxKey = loadOrCreateBoxKey(nodeHome);
const sealed = (value: string) => Buffer.from(boxKey.seal(Buffer.from(value))).toString("base64");
let service: SessionService;
let calls = 0;
const call = (op: string, args: Record<string, unknown> = {}) => service.handle({ id: `c${++calls}`, call: { op, ...args } as never });
const ok = async (op: string, args: Record<string, unknown> = {}) => {
  const reply = await call(op, args);
  if (!("ok" in reply.result)) throw new Error(`${op}: ${JSON.stringify(reply.result)}`);
  return reply.result.ok as Record<string, any>;
};
const until = async (what: string, fn: () => boolean) => {
  for (const end = Date.now() + 20_000; !fn(); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};

const TOKEN = "made-up-token-Qx7Lw2Vb9Rt4";
// Shaped like keys, held by no variable: masked by their shape alone.
const ANTHROPIC = `sk-ant-api03-${"madeUpNotAKey0".repeat(4)}`;
const GITHUB = `ghp_${"MadeUp0NotAToken".repeat(3)}`;
const LEAD = "s-lead";
const AGENT = "s-agent";

const fileOf = (id: string) => {
  const row = service.store.session(id)!;
  return sessionFile(row.local.configDir, row.local.cwd, id)!;
};
const line = (text: string) => `${JSON.stringify({ type: "user", sessionId: LEAD, message: { role: "user", content: text } })}\n`;
const decode = (b64: string) => Buffer.from(b64, "base64").toString("utf8");

beforeAll(async () => {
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
  service.attach(() => {});
  await ok("project_upsert", { projectId: "p1", title: "p1", workspaceRoot: repo });
  await ok("project_env", { projectId: "p1", set: [{ name: "DEPLOY_TOKEN", sealed: sealed(TOKEN) }], remove: [] });
  for (const [id, role] of [[LEAD, "lead"], [AGENT, "worker"]] as const) {
    await ok("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: `${id}-r1`, role });
    await until(`${id}'s first run`, () => service.store.runs(id).some((r) => r.status === "completed"));
  }
});

afterAll(async () => {
  await service.stopAll();
  home.done();
});

test("the node lists that it takes session_copy", () => {
  expect(CAPABILITIES).toContain(CAP_SESSION_COPY);
});

test("a lead with no transcript yet copies as empty", async () => {
  const copy = await ok("session_copy", { sessionId: LEAD });
  expect(copy).toMatchObject({ kind: "session_copy", sessionId: LEAD, projectId: "p1", offset: 0, size: 0, dataB64: "", more: false });
  expect(copy.cwd).toBe(service.store.session(LEAD)!.local.cwd);
});

test("a copy holds the whole lines, with the session's secrets and any key masked", async () => {
  mkdirSync(dirname(fileOf(LEAD)), { recursive: true });
  writeFileSync(fileOf(LEAD), line("first") + line(`printed ${TOKEN} by accident`) + line(`     1\t${GITHUB}\n     2\t${TOKEN}`) + line(`and ${ANTHROPIC} and ${GITHUB}`) + '{"type":"user","sessi');
  const copy = await ok("session_copy", { sessionId: LEAD });
  const text = decode(copy.dataB64);
  expect(copy.offset).toBe(0);
  expect(copy.size).toBe(Buffer.byteLength(text));
  expect(text.split("\n")).toHaveLength(5);
  expect(text.endsWith("\n")).toBe(true);
  expect(text).toContain("first");
  expect(text).toContain("***DEPLOY_TOKEN***");
  expect(text).toContain(KEY_HIDDEN);
  for (const v of [TOKEN, ANTHROPIC, GITHUB]) expect(text).not.toContain(v);
  // The line claude is still writing waits.
  expect(text.endsWith('"content":"and [key hidden] and [key hidden]"}}\n')).toBe(true);
  // Each line is still a record claude reads.
  for (const l of text.trimEnd().split("\n")) expect(() => JSON.parse(l)).not.toThrow();
});

test("a copy goes on from what the workspace holds, and starts again when an earlier line changed", async () => {
  const first = await ok("session_copy", { sessionId: LEAD });
  // Nothing new: an empty piece from the end.
  const same = await ok("session_copy", { sessionId: LEAD, offset: first.size, sha256: first.sha256 });
  expect(same).toMatchObject({ offset: first.size, size: first.size, dataB64: "", sha256: first.sha256, more: false });
  // The line claude was writing ends, and another turn adds one.
  appendFileSync(fileOf(LEAD), `onId":"${LEAD}"}\n${line("second turn")}`);
  const next = await ok("session_copy", { sessionId: LEAD, offset: first.size, sha256: first.sha256 });
  expect(next.offset).toBe(first.size);
  expect(decode(next.dataB64)).toBe(`{"type":"user","sessionId":"${LEAD}"}\n${line("second turn")}`);
  expect(next.size).toBe(first.size + Buffer.byteLength(decode(next.dataB64)));
  // A hash that isn't of the node's start (the workspace holds something else): the whole text again.
  const wrong = await ok("session_copy", { sessionId: LEAD, offset: first.size, sha256: "0".repeat(64) });
  expect(wrong.offset).toBe(0);
  expect(decode(wrong.dataB64)).toBe(decode(first.dataB64) + decode(next.dataB64));
  // The scrub rewrites a line the copy held as it was: the whole text again, from 0.
  writeFileSync(fileOf(LEAD), line("first") + line(`a value ${"Zr8Kq2Lm5Np7Wx4Y"}`) + line("third"));
  const before = await ok("session_copy", { sessionId: LEAD });
  await ok("project_env", { projectId: "p1", set: [{ name: "LATE_KEY", sealed: sealed("Zr8Kq2Lm5Np7Wx4Y") }], remove: [] });
  expect(scrubTranscript(fileOf(LEAD), [["LATE_KEY", "Zr8Kq2Lm5Np7Wx4Y"]])).toBe(true);
  const after = await ok("session_copy", { sessionId: LEAD, offset: before.size, sha256: before.sha256 });
  expect(after.offset).toBe(0);
  expect(decode(after.dataB64)).toContain("***LATE_KEY***");
});

test("an agent's session isn't copied, and an unknown one is not_found", async () => {
  expect((await call("session_copy", { sessionId: AGENT })).result).toMatchObject({ err: { code: "invalid" } });
  expect((await call("session_copy", { sessionId: "nobody" })).result).toMatchObject({ err: { code: "not_found" } });
});

test("a thinking block holding one of the session's secrets goes whole, as its masked text would fail its signature", async () => {
  const thinking = (text: string, signature: string) =>
    `${JSON.stringify({ type: "assistant", sessionId: LEAD, message: { role: "assistant", content: [{ type: "thinking", thinking: text, signature }] } })}\n`;
  const answer = `${JSON.stringify({ type: "assistant", sessionId: LEAD, message: { role: "assistant", content: [{ type: "text", text: "Deployed." }] } })}\n`;
  writeFileSync(fileOf(LEAD), line("deploy it") + thinking(`I'll pass ${TOKEN} to the deploy`, "EqSecretSig") + thinking("then check the logs", "EqCleanSig") + answer);
  const text = decode((await ok("session_copy", { sessionId: LEAD })).dataB64);
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain("EqSecretSig");
  const records = text.trimEnd().split("\n").map((l) => JSON.parse(l));
  // The record of only that block goes; the clean one and the answer stay.
  expect(records).toHaveLength(3);
  expect(records[1].message.content).toEqual([{ type: "thinking", thinking: "then check the logs", signature: "EqCleanSig" }]);
});
