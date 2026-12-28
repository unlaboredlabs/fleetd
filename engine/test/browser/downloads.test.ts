// A screen's downloads (src/browser/calls.ts `downloadsOf`, src/browser/downloads.ts): its node's reports list them,
// kept across a report that leaves them out; a person's Send to chat reads the one named off the screen's machine in
// pieces (the hub's fake node answering `read_download`) and sends it as their own message with it attached, as if they
// had attached it, once however often they press, through either instance. A name the screen didn't download, an
// agent's key, a read-only person, another team and a machine that has let the file go are refused, and nothing is
// stored for them.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { BrowserDownloadSendOutput, BrowserSessionsOutput, ChatHistoryOutput } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { isoMs } from "fleetd/hub/store/time";
import type { SessionCall } from "fleetd/shared/sessions";
import { LEAD_CALLS } from "../../src/browser/area.ts";
import type { Instance } from "../../src/instance.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { s3StandIn } from "../artifacts/s3.ts";
import { instance, key, mcpClient, project, type TestDb, envPatch, startPair, stopCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, type Machine, online } from "../tasks/machine.ts";

const s3 = s3StandIn();
const P1 = { machineId: "devbox", projectId: "p1" };
const SID = `B${"a".repeat(32)}`;
const caller: LeadCaller = { projectRef: P1, by: "lead:devbox/p1", agent: { kind: "task", taskId: "T1" } };
const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(20_000, 0x20), Buffer.from("\n%%EOF\n")]);
type Refused = { refused: { code: string; message: string } };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: TestTeam;
let b: TestTeam;
let m: Machine;
let restoreEnv: () => void = () => {};
/** The pieces the node hands out, at most this many bytes each. */
const PIECE = 8_000;
/** What the node answers a download's read with: the PDF in pieces, unless a test says otherwise. */
let serve: (call: SessionCall & { op: "read_download" }) => Answer = (call) => {
  if (call.name !== "dummy.pdf") return { err: { code: "invalid", message: `No download ${call.name} on this screen.` } };
  const at = call.offset ?? 0;
  return { kind: "image", name: call.name, mime: "application/pdf", bytes: PDF.length, dataB64: PDF.subarray(at, at + PIECE).toString("base64") };
};

const report = (more: Record<string, unknown>) =>
  LEAD_CALLS.browser_session(two.service, a.id, caller, { op: "browser_session", sessionId: SID, threadId: "th1", purpose: "Get the report", state: "live", startedAt: isoMs(NOW), ...more });

beforeAll(async () => {
  clock.at = NOW;
  restoreEnv = envPatch(s3.env());
  ({ db, one, two } = await startPair({ clock }));
  a = await fresh(db, "dla", [one.httpPort, two.httpPort], one);
  b = await fresh(db, "dlb", [one.httpPort, two.httpPort], one);
  for (const t of [a, b]) await project(db, t.id, "devbox", "p1", "Ship the cloud");
  // Team a's machine, linked to instance one.
  m = await online(a, 0, (c) => (c.op === "read_download" ? serve(c) : undefined));
  await until(() => executors(one.service).liveHere(a.id, "devbox"), "devbox followed");
});
afterAll(async () => {
  m.node.close();
  await Promise.all([a.stop(), b.stop()]);
  await stopCluster(db, one, two);
  restoreEnv();
  s3.stop();
});

test("a screen's downloads are kept across its reports, newest last, and sent to the chat as the lead's file card", async () => {
  const at = isoMs(NOW);
  await report({ downloads: [{ name: "dummy.pdf", bytes: PDF.length, at }] });
  // A report that leaves it out, then one that names a newer download: both kept.
  await report({});
  await report({ state: "recorded", endedAt: at, downloads: [{ name: "stock.csv", bytes: 12, at }] });
  const secret = await key(db, a.id, "desk", { role: "operate", human: true });
  const desk = await mcpClient([one.httpPort, two.httpPort], a.name, secret);
  const [{ key_id: deskKey } = { key_id: "" }] = await db.admin<{ key_id: string }[]>`select key_id from agent_keys where team_id = ${a.id} and name = 'desk'`;
  const listed = await desk.call<BrowserSessionsOutput>("browser_sessions", { projectRef: P1 });
  expect(listed.sessions.find((s) => s.sessionId === SID)?.downloads?.map((d) => d.name)).toEqual(["dummy.pdf", "stock.csv"]);

  const sent = await desk.call<BrowserDownloadSendOutput>("browser_download_send", { sessionId: SID, name: "dummy.pdf" });
  expect(sent.attachmentId).toMatch(/^F\d+$/);
  // Read in pieces off the machine, each from where the last ended.
  const reads = m.calls.flatMap((c) => (c.op === "read_download" ? [c.offset ?? 0] : []));
  expect(reads.slice(0, 3)).toEqual([0, PIECE, 2 * PIECE]);
  const [row] = await db.admin<{ by: string; project: string | null; bytes: string; name: string }[]>`
    select by, project, bytes, name from attachments where team_id = ${a.id} and n = ${Number(sent.attachmentId.slice(1))}`;
  expect(row).toEqual({ by: deskKey, project: "devbox/p1", bytes: String(PDF.length), name: "dummy.pdf" });
  const history = await desk.call<ChatHistoryOutput>("chat_history", { projectRef: P1, limit: 5 });
  const posted = history.messages.find((x) => x.messageId === sent.messageId);
  expect(posted).toMatchObject({ author: "human", text: "", attachments: [{ attachmentId: sent.attachmentId, name: "dummy.pdf", mime: "application/pdf", bytes: PDF.length }] });
  // A second press is the same message.
  expect((await desk.call<BrowserDownloadSendOutput>("browser_download_send", { sessionId: SID, name: "dummy.pdf" })).messageId).toBe(sent.messageId);
  expect((await desk.call<ChatHistoryOutput>("chat_history", { projectRef: P1, limit: 5 })).messages.filter((x) => x.author === "human").length).toBe(1);
});

test("a name the screen didn't download, a file its machine let go, an agent, a read-only person and another team are refused", async () => {
  const before = (await db.admin<{ n: number }[]>`select count(*)::int as n from attachments where team_id = ${a.id}`)[0]?.n;
  const desk = await mcpClient([one.httpPort, two.httpPort], a.name, await key(db, a.id, "desk2", { role: "operate", human: true }));
  expect((await desk.call<Refused>("browser_download_send", { sessionId: SID, name: "other.zip" })).refused).toMatchObject({
    code: "not_found",
    message: `Screen ${SID} downloaded no other.zip.`,
  });
  // Listed, but its machine kept it only a day: the node's words, and what to do.
  expect((await desk.call<Refused>("browser_download_send", { sessionId: SID, name: "stock.csv" })).refused).toMatchObject({ code: "invalid", message: "No download stock.csv on this screen." });
  const agent = await mcpClient([one.httpPort], a.name, await key(db, a.id, "agent", { role: "operate" }));
  expect((await agent.call<Refused>("browser_download_send", { sessionId: SID, name: "dummy.pdf" })).refused).toMatchObject({ code: "forbidden" });
  const reader = await mcpClient([one.httpPort], a.name, await key(db, a.id, "viewer", { role: "read", human: true }));
  expect((await reader.call<Refused>("browser_download_send", { sessionId: SID, name: "dummy.pdf" })).refused).toMatchObject({ code: "forbidden" });
  const theirs = await mcpClient([one.httpPort], b.name, await key(db, b.id, "desk", { role: "operate", human: true }));
  expect((await theirs.call<Refused>("browser_download_send", { sessionId: SID, name: "dummy.pdf" })).refused).toMatchObject({ code: "not_found", message: `No screen ${SID}.` });
  expect((await db.admin<{ n: number }[]>`select count(*)::int as n from attachments where team_id = ${a.id}`)[0]?.n).toBe(before);
});
