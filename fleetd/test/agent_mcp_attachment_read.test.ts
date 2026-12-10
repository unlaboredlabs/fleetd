// agent-mcp's `attachment_read` (src/cli/agent_mcp/index.ts) + hub's `readPiece` (src/hub/intake/attachments.ts):
// real file round trips through the JSON-RPC tool path, multi-piece assembly, and loud failures whenever the
// workspace returns an empty, short, oversized, corrupt, or truncated file.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handle, type LeadDeps } from "../src/cli/agent_mcp/index.ts";
import { claim, dir, put, ATTACHMENT_READ_PIECE } from "../src/hub/intake/attachments.ts";
import { registerLeadCalls } from "../src/hub/intake/chat_file.ts";
import { type LeadCall, leadCalls } from "../src/hub/lead_calls/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { ProjectRef, ProjectSummary } from "../src/shared/contracts.ts";
import { tempHome } from "./helpers.ts";
import { intakeHub } from "./intake-kit.ts";
import { key } from "./work-kit.ts";

const APP: ProjectRef = { machineId: "devbox", projectId: "app" };
const WORKSPACE = "/srv/devbox/app";
const me = key("operate", { human: true, name: "k1", machines: ["devbox"] });
const b64 = (b: Uint8Array | string) => Buffer.from(b).toString("base64");

let home: ReturnType<typeof tempHome>;
let tmp: string;
const cleanups: (() => void)[] = [];

beforeEach(() => {
  home = tempHome();
  tmp = join(home.dir, "tmp");
  mkdirSync(tmp, { recursive: true });
});

afterEach(() => {
  for (const done of cleanups.splice(0)) done();
  home.done();
});

/** Real hub with `attachment_read` wired through `leadCalls().answer`, answering `agent-mcp` calls. */
function hubRig() {
  const r = intakeHub();
  cleanups.push(r.home.done);
  store(r.hub).projectsUpsertMany("devbox", [
    { ...APP, title: "App", workspaceRoot: WORKSPACE, lastActivityAt: "", threads: { failed: 0, idle: 0, running: 0, waiting: 0 } } as unknown as ProjectSummary,
  ]);
  r.hub.db.conn
    .query("INSERT INTO tasks (machine_id, project_id, workstream_id, state, thread_id, data) VALUES ('devbox', 'app', 'W1', 'running', 'task-1', ?)")
    .run(JSON.stringify({ taskId: "T1", projectRef: APP }));
  registerLeadCalls(r.hub);
  const calls: Record<string, unknown>[] = [];
  const deps: LeadDeps = {
    pwd: WORKSPACE,
    sock: "/nowhere.sock",
    thread: "task-1",
    cwd: WORKSPACE,
    tmp,
    send: async (_socket, frame) => {
      calls.push(frame.call as Record<string, unknown>);
      const answered = await leadCalls(r.hub).answer("devbox", {
        id: String(frame.id),
        cwd: String(frame.cwd),
        threadId: typeof frame.threadId === "string" ? frame.threadId : undefined,
        call: frame.call as LeadCall,
      });
      return { t: "lead_result", ...answered };
    },
  };
  return { ...r, deps, calls };
}

async function readAttachment(attachmentId: string, deps: LeadDeps) {
  const out = (await handle(
    "worker",
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "attachment_read", arguments: { attachmentId } } },
    deps,
  )) as { result: { content: { text: string }[]; isError: boolean } };
  return { text: out.result.content[0]!.text, isError: out.result.isError };
}

function fakeDeps(responder: (call: Record<string, unknown>, n: number) => Record<string, unknown>): LeadDeps {
  let n = 0;
  return {
    pwd: WORKSPACE,
    sock: "/nowhere.sock",
    thread: "task-1",
    cwd: WORKSPACE,
    tmp,
    send: async (_socket, frame) => responder(frame.call as Record<string, unknown>, n++),
  };
}

test("round trip: pasted text and multi-piece (>4 MiB) attachments land byte-for-byte with matching sha256", async () => {
  const { hub, deps, calls } = hubRig();
  // 6041-byte UTF-8 pasted text, matching the reported pasted-1.txt size.
  const pasted = "Line of pasted brief content with unicode — café.\n".repeat(130).slice(0, 6041);
  const pastedBytes = new TextEncoder().encode(pasted);
  const uploaded = await put(hub, me, { name: "pasted-1.txt", mime: "text/plain", dataB64: b64(pastedBytes) });
  claim(hub, [uploaded.attachmentId], APP);

  const got = await readAttachment(uploaded.attachmentId, deps);
  const saved = join(tmp, "fleetd-attachments", uploaded.attachmentId, "pasted-1.txt");
  expect(got).toEqual({
    isError: false,
    text: `Saved ${uploaded.attachmentId} (pasted-1.txt, ${pastedBytes.length} bytes) at ${saved}: open it with Read.`,
  });
  expect(statSync(saved).size).toBe(pastedBytes.length);
  expect(readFileSync(saved, "utf8")).toBe(pasted);
  expect(readdirSync(join(tmp, "fleetd-attachments", uploaded.attachmentId))).toEqual(["pasted-1.txt"]);

  // Multi-piece file: larger than ATTACHMENT_READ_PIECE (4 MiB), requires two attachment_read calls.
  calls.length = 0;
  const big = Buffer.alloc(ATTACHMENT_READ_PIECE + 12345);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 0xff;
  // Valid PDF header so intake accepts raw binary bytes.
  big.write("%PDF-1.7\n", 0, "ascii");
  const bigUp = await put(hub, me, { name: "spec.pdf", mime: "application/pdf", dataB64: b64(big) });
  claim(hub, [bigUp.attachmentId], APP);

  const bigGot = await readAttachment(bigUp.attachmentId, deps);
  const bigSaved = join(tmp, "fleetd-attachments", bigUp.attachmentId, "spec.pdf");
  expect(bigGot.isError).toBe(false);
  expect(calls.map((c) => c.offset)).toEqual([0, ATTACHMENT_READ_PIECE]);
  expect(statSync(bigSaved).size).toBe(big.length);
  expect(Buffer.compare(readFileSync(bigSaved), big)).toBe(0);
});

test("hub refuses to serve a truncated or 0-byte blob on disk, and attachment_read writes nothing", async () => {
  const { hub, deps } = hubRig();
  const body = "Full pasted brief content.\n".repeat(250);
  const uploaded = await put(hub, me, { name: "pasted-1.txt", mime: "text/plain", dataB64: b64(body) });
  claim(hub, [uploaded.attachmentId], APP);
  // Corrupt the stored blob on the hub's disk to 0 bytes.
  truncateSync(join(dir(hub), uploaded.sha256), 0);

  const out = await readAttachment(uploaded.attachmentId, deps);
  expect(out.isError).toBe(true);
  expect(out.text).toContain("0 bytes");
  expect(out.text).toContain(`${uploaded.bytes} bytes`);
  expect(existsSync(join(tmp, "fleetd-attachments", uploaded.attachmentId, "pasted-1.txt"))).toBe(false);

  // Re-uploading the same bytes replaces the 0-byte blob on disk instead of discarding the fresh copy.
  const reuploaded = await put(hub, me, { name: "pasted-1.txt", mime: "text/plain", dataB64: b64(body) });
  claim(hub, [reuploaded.attachmentId], APP);
  const healed = await readAttachment(reuploaded.attachmentId, deps);
  expect(healed.isError).toBe(false);
  expect(readFileSync(join(tmp, "fleetd-attachments", reuploaded.attachmentId, "pasted-1.txt"), "utf8")).toBe(body);
});

test("fails loudly and leaves no file when workspace reports non-zero size with empty dataB64 (0-byte bug)", async () => {
  const deps = fakeDeps(() => ({
    t: "lead_result",
    id: "1",
    result: {
      op: "attachment_read",
      attachmentId: "F5493",
      name: "pasted-1.txt",
      mime: "text/plain",
      bytes: 6041,
      offset: 0,
      dataB64: "",
    },
  }));

  const out = await readAttachment("F5493", deps);
  expect(out.isError).toBe(true);
  expect(out.text).toContain("F5493 (pasted-1.txt) not saved");
  expect(out.text).toContain("0 of 6041 bytes");
  expect(existsSync(join(tmp, "fleetd-attachments", "F5493"))).toBe(false);
});

test("fails loudly, cleans up .part, and preserves any earlier good copy on short read or hash mismatch", async () => {
  const dirPath = join(tmp, "fleetd-attachments", "F77");
  mkdirSync(dirPath, { recursive: true });
  const existing = join(dirPath, "brief.txt");
  writeFileSync(existing, "previous complete file");

  // Short read across pieces: piece 1 returns 10 bytes of 100, piece 2 returns empty.
  const shortDeps = fakeDeps((_call, n) => ({
    t: "lead_result",
    id: String(n),
    result: {
      op: "attachment_read",
      attachmentId: "F77",
      name: "brief.txt",
      mime: "text/plain",
      bytes: 100,
      offset: n === 0 ? 0 : 10,
      dataB64: n === 0 ? b64("0123456789") : "",
    },
  }));
  const shortOut = await readAttachment("F77", shortDeps);
  expect(shortOut.isError).toBe(true);
  expect(shortOut.text).toContain("10 of 100 bytes");
  expect(readdirSync(dirPath)).toEqual(["brief.txt"]);
  expect(readFileSync(existing, "utf8")).toBe("previous complete file");

  // Right byte count, wrong SHA-256 hash.
  const payload = "corrupted payload bytes";
  const badHashDeps = fakeDeps(() => ({
    t: "lead_result",
    id: "1",
    result: {
      op: "attachment_read",
      attachmentId: "F77",
      name: "brief.txt",
      mime: "text/plain",
      bytes: payload.length,
      sha256: "0".repeat(64),
      offset: 0,
      dataB64: b64(payload),
    },
  }));
  const hashOut = await readAttachment("F77", badHashDeps);
  expect(hashOut.isError).toBe(true);
  expect(hashOut.text).toContain("SHA-256 mismatch");
  expect(readdirSync(dirPath)).toEqual(["brief.txt"]);
  expect(readFileSync(existing, "utf8")).toBe("previous complete file");

  // Oversized piece: more bytes than recorded size.
  const overDeps = fakeDeps(() => ({
    t: "lead_result",
    id: "1",
    result: {
      op: "attachment_read",
      attachmentId: "F77",
      name: "brief.txt",
      mime: "text/plain",
      bytes: 5,
      offset: 0,
      dataB64: b64("0123456789"),
    },
  }));
  const overOut = await readAttachment("F77", overDeps);
  expect(overOut.isError).toBe(true);
  expect(overOut.text).toContain("more than the recorded 5 bytes");
  expect(readdirSync(dirPath)).toEqual(["brief.txt"]);
});

test("still succeeds against an older workspace that omits sha256 when all bytes match", async () => {
  const payload = "complete file without sha256 field";
  const deps = fakeDeps(() => ({
    t: "lead_result",
    id: "1",
    result: {
      op: "attachment_read",
      attachmentId: "F88",
      name: "notes.txt",
      mime: "text/plain",
      bytes: payload.length,
      offset: 0,
      dataB64: b64(payload),
    },
  }));
  const out = await readAttachment("F88", deps);
  const saved = join(tmp, "fleetd-attachments", "F88", "notes.txt");
  expect(out.isError).toBe(false);
  expect(readFileSync(saved, "utf8")).toBe(payload);

  // A genuinely empty (0-byte) file still saves cleanly.
  const emptyDeps = fakeDeps(() => ({
    t: "lead_result",
    id: "1",
    result: { op: "attachment_read", attachmentId: "F89", name: "empty.txt", mime: "text/plain", bytes: 0, offset: 0, dataB64: "" },
  }));
  const emptyOut = await readAttachment("F89", emptyDeps);
  const emptySaved = join(tmp, "fleetd-attachments", "F89", "empty.txt");
  expect(emptyOut.isError).toBe(false);
  expect(statSync(emptySaved).size).toBe(0);

  // Wrong offset on a later piece fails loudly instead of silently duplicating bytes.
  const badOffsetDeps = fakeDeps((_call, n) => ({
    t: "lead_result",
    id: String(n),
    result: {
      op: "attachment_read",
      attachmentId: "F90",
      name: "two.txt",
      mime: "text/plain",
      bytes: 10,
      offset: 0,
      dataB64: b64("01234"),
    },
  }));
  const badOffsetOut = await readAttachment("F90", badOffsetDeps);
  expect(badOffsetOut.isError).toBe(true);
  expect(badOffsetOut.text).toContain("returned offset 0, expected 5");
  expect(existsSync(join(tmp, "fleetd-attachments", "F90", "two.txt"))).toBe(false);
});
