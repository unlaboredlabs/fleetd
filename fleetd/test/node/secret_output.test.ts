// A command that prints a session's secret by accident: whole, or line by line as `env | cut -d= -f1` prints a
// multi-line value (a PEM key's body lines, the last one cut at its `=` padding). The node's stored transcript, the
// agent's chat text, a call it posts, a screen recording's action log and claude's own conversation file (once its
// claude exits) show only the marker, and the session resumes from that file as before. Live text streamed in small
// pieces leaks none of it either, nor a private key the session doesn't hold. Made-up values only.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { appendAction, Scrub, Steps } from "../../src/node/browser/record.ts";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { scrubTranscript, scrubTranscriptInPieces } from "../../src/node/sessions/scrub.ts";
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
  gitRepo(repo);
  service = await SessionService.start({ ...sessionConfig(home.dir), boxKey });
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

test("a replaced lead's stop is answered before its long conversation file is masked, and the file still ends up masked and whole", async () => {
  await ok("launch", { sessionId: "s2", projectId: "p1", role: "lead", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "print:DEPLOY_TOKEN", runId: "o1" });
  await until("the run", () => service.store.session("s2")?.summary.latestRun?.status === "completed");
  const file = join(home.dir, ".claude", "projects", realpathSync(repo).replace(/[^A-Za-z0-9]/g, "-"), "s2.jsonl");
  const plain = `${JSON.stringify({ type: "user", message: { role: "user", content: "a line of a build log – ".repeat(4096) } })}\n`;
  appendFileSync(file, plain.repeat(100) + `${JSON.stringify({ type: "user", message: { role: "user", content: `it is ${TOKEN}` } })}\n`);
  const before = readFileSync(file, "utf8").split("\n");
  const inode = statSync(file).ino;
  const stopped = ok("stop", { sessionId: "s2", superseded: true });
  // The session has ended while its file is still the one claude left.
  while (service.store.session("s2")!.local.pid !== undefined) await new Promise((next) => setImmediate(next));
  expect(statSync(file).ino).toBe(inode);
  await stopped;
  await until("the masked file", () => statSync(file).ino !== inode);
  const after = readFileSync(file, "utf8").split("\n");
  expect(leaks(after.join("\n"))).toEqual([]);
  expect(after).toHaveLength(before.length);
  expect(after.at(-2)).toContain("it is ***DEPLOY_TOKEN***");
  expect(before.filter((line, i) => !leaks(line).length && line !== after[i])).toEqual([]);
});

test("a conversation file masked in pieces is the one masked whole", async () => {
  const line = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: text } });
  const lines = Array.from({ length: 60 }, (_, i) => line(i % 7 === 3 ? `${"é–".repeat(9000)}${TOKEN}\n${KEY}` : "é–".repeat(20_000)));
  const [whole, pieces] = ["whole.jsonl", "pieces.jsonl"].map((name) => join(home.dir, name)) as [string, string];
  for (const file of [whole, pieces]) appendFileSync(file, lines.join("\n"));
  const secrets: [string, string][] = [["DEPLOY_TOKEN", TOKEN], ["APP_KEY", KEY]];
  expect(scrubTranscript(whole, secrets)).toBe(true);
  expect(await scrubTranscriptInPieces(pieces, secrets)).toBe(true);
  expect(readFileSync(pieces).equals(readFileSync(whole))).toBe(true);
  expect(leaks(readFileSync(pieces, "utf8"))).toEqual([]);
  expect(await scrubTranscriptInPieces(pieces, secrets)).toBe(false);
});

test("a session running cat on env.sh, printf %q, and base64 wrap shows no line of a multi-line secret in tool output or transcript", async () => {
  await ok("launch", { sessionId: "s4", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "shell:APP_KEY", runId: "sh1" });
  await until("the shell run", () => service.store.session("s4")?.summary.latestRun?.status === "completed");

  const [items] = service.store.newestItems("s4", 50);
  const outputs = items.flatMap((i) => (i.kind.type === "command" ? [i.kind.output ?? ""] : []));
  expect(outputs).toHaveLength(1);
  const [messages] = service.store.newestMessages("s4", 50);
  const said = messages.map((m) => m.text).join("\n");
  const file = join(home.dir, ".claude", "projects", realpathSync(repo).replace(/[^A-Za-z0-9]/g, "-"), "s4.jsonl");
  await ok("stop", { sessionId: "s4" });

  const b64Lines = Buffer.from(KEY, "utf8").toString("base64").match(/.{1,76}/g)!.filter((l) => l.length >= 8);
  for (const text of [outputs[0]!, JSON.stringify(items), JSON.stringify(service.store.session("s4")?.summary), said, readFileSync(file, "utf8")]) {
    expect(leaks(text)).toEqual([]);
    expect(pieceLeaks(text)).toEqual([]);
    expect(b64Lines.filter((l) => text.includes(l))).toEqual([]);
  }
});

test("a command with a secret in it that claude asks before runs as claude wrote it, never the masked copy the node keeps", async () => {
  // Under full access the node allows it itself; its copy of the input is masked, and the allow carries none of it.
  await ok("launch", { sessionId: "s9", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "ask:DEPLOY_TOKEN", runId: "r1" });
  await until("the allowed run", () => service.store.session("s9")?.summary.latestRun?.status === "completed");
  expect(service.store.newestMessages("s9", 5)[0].at(-1)?.text).toBe("ok: ask:DEPLOY_TOKEN (ran claude's command)");
  // In manual mode the prompt waits for the hub with the masked copy, what a person sees.
  await ok("launch", { sessionId: "s10", projectId: "p1", runtimeMode: "approval-required", workspace: { type: "root" }, prompt: "ask:DEPLOY_TOKEN", runId: "r1" });
  const pending = await until("the prompt", () => service.store.session("s10")?.summary.pendingPermission);
  expect(pending.input).toEqual({ command: "echo '***DEPLOY_TOKEN***' | wc -c" });
});
