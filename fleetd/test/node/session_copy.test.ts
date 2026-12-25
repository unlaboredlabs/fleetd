// A lead's Claude session as the workspace copies it after each turn (`session_copy`): claude's own file of it up to its
// last whole line, the session's secrets and any well-known key masked, only what is new once the workspace holds the
// start, and all of it again when an earlier line changed (a scrub). An agent's session isn't copied, and an unknown one
// is not_found. Made-up values only.
import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { sessionFile } from "../../src/node/runner/claude.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { KEY_HIDDEN } from "../../src/shared/session_copy.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sealer, sessionConfig, until } from "./session-kit.ts";

setDefaultTimeout(30_000);
const home = tempHome();
const nodeHome = join(home.dir, "node");
const repo = join(home.dir, "repo");
const boxKey = loadOrCreateBoxKey(nodeHome);
const sealed = sealer(boxKey);
let service: SessionService;
const { ok } = hubCalls(() => service);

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
  gitRepo(repo);
  service = await SessionService.start({ ...sessionConfig(home.dir), boxKey });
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

test("a session_copy whose file the disk is slow to give leaves the node free to answer runner checks", async () => {
  const file = fileOf(LEAD);
  mkdirSync(dirname(file), { recursive: true });
  rmSync(file, { force: true });
  // Reading a pipe waits until something writes to it.
  expect(spawnSync("mkfifo", [file]).status).toBe(0);
  try {
    const copy = ok("session_copy", { sessionId: LEAD });
    // Opens once the copy reads it.
    const pipe = await fs.open(file, "w");
    expect((await ok("runner_info")).kind).toBe("runner_info");
    await pipe.writeFile(line("ready"));
    await pipe.close();
    expect(decode((await copy).dataB64)).toBe(line("ready"));
  } finally {
    rmSync(file);
  }
});

test("a stalled folder_copy leaves the node free to answer runner checks", async () => {
  writeFileSync(join(repo, "notes.txt"), "notes");
  const started = Promise.withResolvers<void>();
  const disk = Promise.withResolvers<Buffer>();
  const files: { readFile(path: string): Promise<Buffer> } = fs;
  const read = spyOn(files, "readFile").mockImplementationOnce(() => {
    started.resolve();
    return disk.promise;
  });
  try {
    const copy = ok("folder_copy", { projectId: "p1" });
    expect(await Promise.race([started.promise, copy])).toBeUndefined();
    expect((await ok("runner_info")).kind).toBe("runner_info");
    disk.resolve(Buffer.from("notes"));
    expect((await copy).kind).toBe("folder_copy");
  } finally {
    disk.resolve(Buffer.alloc(0));
    read.mockRestore();
  }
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
