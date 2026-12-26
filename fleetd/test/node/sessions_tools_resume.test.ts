// A session's claude keeps the definition of each fleetd tool it started with, whatever a later tools/list says. After
// an update changes one, the session's next turn resumes it first, once, with a line in its steps; a message sent
// during that resume lands once. A tool that is only new reaches it through tools/list_changed, with no resume.
import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { toolMarks } from "../../src/cli/agent_mcp/tools.ts";
import { sessionFile } from "../../src/node/runner/claude.ts";
import { changesMade } from "../../src/node/secrets/files.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { hubCalls, sessionConfig, until } from "./session-kit.ts";

const home = tempHome();
const repo = join(home.dir, "repo");
let service: SessionService;

const config = () => sessionConfig(home.dir);
setDefaultTimeout(30_000);
const { ok } = hubCalls(() => service);

const ID = "s-lead";
const marksFile = () => join(home.dir, "node", "sessions", ID, "tools.json");
const pid = () => service.store.session(ID)!.local.pid;
const run = (runId: string) => service.store.runs(ID).find((r) => r.id === runId);
const done = (runId: string) => until(`${runId} to complete`, () => run(runId)?.status === "completed");
const said = (text: string) => service.store.newestMessages(ID, 200)[0].filter((m) => m.text === text).length;
const resumes = () => service.store.newestItems(ID, 200)[0].filter((i) => i.kind.type === "starting" && i.kind.text === "Picked up fleetd's updated tools");
const send = (runId: string, text: string) => ok("send", { sessionId: ID, runId, text });
/** Claude Code 2.1.314's conversation of a session started on a tool described "OLD-ALPHA": the saved request's
 * records in it, which a resume sends again unless they come out (../../src/node/sessions/saved_request.ts). */
const TRANSCRIPT = readFileSync(join(import.meta.dir, "../fixtures/claude-sessions/2.1.314-tool-changed.jsonl"), "utf8");
const transcript = () => {
  const row = service.store.session(ID)!;
  return sessionFile(row.local.configDir, row.local.cwd, ID)!;
};
const putTranscript = (text: string) => {
  mkdirSync(dirname(transcript()), { recursive: true });
  writeFileSync(transcript(), text);
};

beforeAll(async () => {
  mkdirSync(repo, { recursive: true });
  spawnSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  service = await SessionService.start(config());
  service.attach(() => {});
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  await ok("launch", { sessionId: ID, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "one", runId: "r1", role: "lead" });
  await done("r1");
  await changesMade();
});

afterAll(async () => {
  await service.stopAll();
  home.done();
});

test("after an update changes a tool it has, the next turn resumes it once, and a message sent meanwhile lands once", async () => {
  // What an older build's node kept: `checklist` as it was before the update gave it a new field.
  writeFileSync(marksFile(), JSON.stringify({ ...toolMarks("lead"), checklist: "the older checklist" }));
  putTranscript(TRANSCRIPT);
  const before = pid();
  // A conversation can be hundreds of MB: going through it on the node's one thread held up every agent of the machine.
  const onThread: string[] = [];
  const file = transcript();
  const spies = (["readFileSync", "writeFileSync", "renameSync"] as const).map((name) => {
    const real = fs[name] as (...args: unknown[]) => unknown;
    return spyOn(fs as unknown as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation((...args) => {
      if (String(args[0]).startsWith(file)) onThread.push(name);
      return real(...args);
    });
  });
  const turn = send("r4", "four");
  // Sent while the conversation is looked at for the turn before.
  const next = send("r4b", "four and a half");
  await until("the resume's step", () => resumes().length === 1);
  // Sent while the old claude is closing and the new one starts.
  await send("r5", "five");
  await Promise.all([turn, next]);
  await done("r4");
  await done("r4b");
  await done("r5");
  for (const spy of spies) spy.mockRestore();
  expect(onThread).toEqual([]);
  expect(["r4", "r4b", "r5"].map((r) => run(r)!.ordinal)).toEqual([2, 3, 4]);
  expect(pid()).not.toBe(before);
  expect(["four", "ok: four", "four and a half", "ok: four and a half", "five", "ok: five"].map(said)).toEqual([1, 1, 1, 1, 1, 1]);
  expect(resumes()).toHaveLength(1);
  expect(resumes()[0]!.runId).toBe("r4");
  await changesMade();
  expect(JSON.parse(readFileSync(marksFile(), "utf8"))).toEqual(toolMarks("lead"));
  // Its saved request came out before the resume, and nothing else did: claude reads its tools afresh.
  const kept = readFileSync(transcript(), "utf8");
  expect(kept).not.toContain("OLD-ALPHA");
  expect(kept.split("\n").length).toBe(TRANSCRIPT.split("\n").length - 3);
  // One resume per update: the turns after it run on.
  const after = pid();
  await send("r6", "six");
  await done("r6");
  expect(pid()).toBe(after);
  expect(resumes()).toHaveLength(1);
});

test("a stop sent while the conversation is looked at for a message comes after that message", async () => {
  let turns = 0;
  /** A message on older tools, then `op` before the look for it is over. Its claude stays, unless `conversation` holds
   * a saved request to take out. */
  const overtaken = async (text: string, op: string, args: Record<string, unknown>, conversation = "{}\n") => {
    const first = `s${++turns}`;
    await send(first, first);
    await done(first);
    await changesMade();
    writeFileSync(marksFile(), JSON.stringify({ ...toolMarks("lead"), checklist: "the older checklist" }));
    putTranscript(conversation);
    const runId = `${first}-next`;
    const turn = send(runId, text);
    await ok(op, { sessionId: ID, ...args });
    await turn;
    return runId;
  };
  const stopped = await overtaken("hang: one", "interrupt", { reason: "stopped by the person" });
  expect(run(stopped)?.status).toBe("interrupted");
  // The message waits for the claude that takes the new tools: stopped before, it never goes to it.
  const had = resumes().length;
  const closing = await overtaken("hang: one and a half", "interrupt", { reason: "stopped by the person" }, TRANSCRIPT);
  expect(resumes()).toHaveLength(had + 1);
  expect(run(closing)).toMatchObject({ status: "interrupted" });
  expect(run(closing)!.startedAt).toBeUndefined();
  // The session's task ended: its claude goes only when it has nothing to do.
  const idle = await overtaken("two", "stop", { idle: true });
  await done(idle);
  expect(said("ok: two")).toBe(1);
  const cancelled = await overtaken("hang: three", "stop", { removeWorktree: false });
  expect(run(cancelled)?.endedAt).toBeString();
});
