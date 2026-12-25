// `fleetd agent-mcp --role lead|worker`: the MCP server (stdio, one JSON-RPC
// message per line) the node puts in every lead's and task's `--mcp-config`. Each tool is one lead-side call, sent
// through the node's socket with the session's `FLEETD_THREAD_ID`; the hub decides who may make it. The role only
// picks which tools are listed. Results that take time (a task's result, an answer, an approval) arrive in a later
// wake, never by polling. The tools listed are the node's: a node updated since the session started runs a newer
// build, whose tools this server takes and announces with `notifications/tools/list_changed` (`serve`).
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newCallId } from "../../shared/lead_once.ts";
import { MAX_INPUT_BYTES, validateJob } from "../../shared/jobs.ts";
import { PC_FETCH_CHUNK_BYTES, PC_FETCH_FILE_BYTES } from "../../shared/personal_computer.ts";
import { withSessionFile } from "../../node/actions/image.ts";
import { VERSION } from "../../shared/version.ts";
import { CODE_CHECKOUT } from "../../shared/lean_writer.ts";
import { codeQuestion, codeTool } from "./code_question.ts";
import { checkArguments } from "./check.ts";
import { at, isObject, rustJson } from "./json.ts";
import { browserResult, errorResult, toolResult, type ToolResult } from "./results.ts";
import { callerCwd, NODE_RESTARTING, nodeSocketPath, osError, sendToNode } from "./socket.ts";
import { storeSecret } from "./store.ts";
import { sealJobFile } from "../job_secret.ts";
import { snapshotHash, toolList, toolsFor, SNAPSHOT, useSnapshot, type Role, type Snapshot } from "./tools.ts";
import { MONITOR_SOCK_ENV, sendMonitorRequest } from "../../node/runner/host/monitor.ts";

export { SERVER_NAME } from "./tools.ts";

const PROTOCOL_VERSION = "2025-06-18";
/** contracts' artifacts.rs `ARTIFACT_TEXT_CAP`, in UTF-16 units as the app counts. */
const ARTIFACT_TEXT_CAP = 2_000_000;
const NODE_TIMEOUT_MS = 90_000;
/** How often a running server asks the node whether its tools changed. */
export const TOOLS_EVERY_MS = 15_000;
/** How long the first tools/list waits for the node's tools before it lists this build's. */
const FIRST_TOOLS_WAIT_MS = 3_000;

type Call = Record<string, unknown>;
const isBrowserOp = (op: unknown) => SNAPSHOT.tools.some((t) => t.browser && t.op === op);

/** The lead call a `tools/call` makes, or (thrown, a string) why its arguments are not one. */
export function callOf(role: Role, name: string, args: unknown): Call {
  const tool = toolsFor(role).find((t) => t.name === name);
  if (!tool) throw `No tool ${name} here.`;
  if (args !== null && args !== undefined && !isObject(args)) throw "The arguments must be an object.";
  const call: Call = { ...(args ?? {}), op: tool.op };
  const { op: _, ...fields } = call;
  const why = checkArguments(tool.name, tool.inputSchema, fields);
  if (why !== undefined) throw `Invalid arguments for ${name}: ${why}.`;
  return call;
}

/** A publish with `path` sends the file's text as `content`, read here, in the agent's own session: relative to its
 * working directory, or absolute. Its format follows the file's extension unless the call names one. */
export function readArtifactPath(call: Call, cwd: string): void {
  if (call.op !== "artifact_publish" || typeof call.content === "string") return;
  const path = call.path;
  if (typeof path !== "string") throw "Give content or path for the artifact.";
  let bytes: Buffer;
  try {
    bytes = readFileSync(path.startsWith("/") ? path : join(cwd, path));
  } catch (error) {
    throw `Can't read ${path}: ${osError(error)}.`;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw `${path} isn't UTF-8 text.`;
  }
  if (text === "") throw `${path} is empty.`;
  if (text.length > ARTIFACT_TEXT_CAP) {
    throw `${path} is longer than ${ARTIFACT_TEXT_CAP} characters: split it, or link large data out.`;
  }
  if (call.format === undefined || call.format === null) {
    const lower = path.toLowerCase();
    call.format = lower.endsWith(".html") || lower.endsWith(".htm") ? "html" : "md";
  }
  call.content = text;
}

/** Where the server runs and how it reaches the node; tests swap `send`. */
export interface LeadDeps {
  pwd: string | undefined;
  sock: string | undefined;
  /** `FLEETD_THREAD_ID`: set inside a fleetd session, so the hub knows which agent is calling. */
  thread: string | undefined;
  cwd: string;
  /** Where `attachment_read` saves a file: the session's own TMPDIR. */
  tmp?: string;
  /** `FLEETD_MONITOR_SOCK`: unix socket on the session host for the `monitor` tool. */
  monitorSock?: string;
  checkout?: string;
  send: (socket: string, frame: Call) => Promise<Record<string, unknown>>;
}

/** The real process's deps. */
export const envDeps = (): LeadDeps => ({
  pwd: process.env.PWD,
  sock: process.env.FLEETD_NODE_SOCK,
  thread: process.env.FLEETD_THREAD_ID,
  cwd: process.cwd(),
  tmp: process.env.TMPDIR || tmpdir(),
  monitorSock: process.env[MONITOR_SOCK_ENV],
  checkout: process.env[CODE_CHECKOUT],
  send: (socket, frame) => sendToNode(socket, frame, NODE_TIMEOUT_MS),
});

/** One lead call (`{"op": …, …}`) to the hub through the node: the answer frame, or (thrown) why the node could not
 * be asked. Each call has its own id, so one sent again after a cut is answered once (../../shared/lead_once.ts). */
export function sendCall(call: Call, deps: LeadDeps): Promise<Record<string, unknown>> {
  const frame: Call = {
    t: isBrowserOp(call.op) ? "browser_call" : "lead_call",
    id: newCallId(process.pid, randomUUID()),
    cwd: callerCwd(deps.pwd, deps.cwd),
    call,
  };
  if (deps.thread) frame.threadId = deps.thread;
  return deps.send(nodeSocketPath(deps.sock), frame);
}

/** Why the node could not be asked, as the tool's error. */
function unreachableResult(unreachable: unknown): ToolResult {
  if (String(unreachable).startsWith(NODE_RESTARTING)) return errorResult(String(unreachable));
  return errorResult(`${unreachable}. Carry on without this call and say so in your result.`);
}

/** What one `attachment_read` asks the hub for: its ATTACHMENT_READ_PIECE, well inside a node frame. */
const ATTACHMENT_PIECE = 4 * 1024 * 1024;

/** SHA-256 hex digest of a file on disk, read in chunks so a 25 MiB file never sits in memory whole. */
function sha256File(path: string): string {
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(path, "r");
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

const VALID_B64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * `attachment_read`: the file, a piece at a time, saved in this session's own TMPDIR, which is where the agent runs
 * (a worktree, a hosted box), and out of its worktree, so git never sees it. Verifies the written size (and SHA-256
 * when the workspace reports it) on disk before moving it into place and reporting success.
 */
export async function saveAttachment(call: Call, deps: LeadDeps): Promise<ToolResult> {
  const id = String(call.attachmentId);
  let file: string | undefined;
  let part: string | undefined;
  let name = "";
  let size = 0;
  let expectedSha: string | undefined;
  const fail = (why: string): ToolResult => {
    if (part !== undefined) rmSync(part, { force: true });
    return errorResult(why);
  };
  let written = 0;
  for (let offset = 0; file === undefined || offset < size; ) {
    let answer: Record<string, unknown>;
    try {
      answer = await sendCall({ op: "attachment_read", attachmentId: id, offset, length: ATTACHMENT_PIECE }, deps);
    } catch (unreachable) {
      if (part !== undefined) rmSync(part, { force: true });
      return unreachableResult(unreachable);
    }
    if (!("result" in answer)) {
      if (part !== undefined) rmSync(part, { force: true });
      return toolResult(answer);
    }
    const result = answer.result;
    const rawB64 = at(result, "dataB64");
    if (typeof rawB64 !== "string" || rawB64.length % 4 !== 0 || !VALID_B64.test(rawB64)) {
      return fail(`${id} not saved: workspace sent invalid attachment data at offset ${offset}.`);
    }
    const returnedOffset = at(result, "offset");
    if (typeof returnedOffset === "number" && returnedOffset !== offset) {
      return fail(`${id} not saved: workspace returned offset ${returnedOffset}, expected ${offset}.`);
    }
    const piece = Buffer.from(rawB64, "base64");
    const rawBytes = at(result, "bytes");
    const rawSha = at(result, "sha256");
    if (file === undefined) {
      name = String(at(result, "name") ?? id);
      if (typeof rawBytes !== "number" || !Number.isSafeInteger(rawBytes) || rawBytes < 0) {
        return fail(`${id} (${name}) not saved: workspace did not report a valid file size.`);
      }
      size = rawBytes;
      if (typeof rawSha === "string" && rawSha !== "") expectedSha = rawSha.toLowerCase();
      if (piece.length === 0 && size > 0) {
        return fail(`${id} (${name}) not saved: workspace returned 0 of ${size} bytes.`);
      }
      if (piece.length > size) {
        return fail(`${id} (${name}) not saved: workspace returned ${piece.length} bytes, more than the recorded ${size} bytes.`);
      }
      try {
        const dir = join(deps.tmp ?? tmpdir(), "fleetd-attachments", id);
        mkdirSync(dir, { recursive: true });
        // The hub's names are safe ones already; this keeps the file in its folder whatever it says.
        file = join(dir, name.replace(/[/\\\0]/g, "_").replace(/^\.+/, "") || id);
        part = `${file}.${randomUUID()}.part`;
        writeFileSync(part, piece);
      } catch (error) {
        return fail(`${id} not saved: ${osError(error)}.`);
      }
    } else {
      if (typeof rawBytes === "number" && rawBytes !== size) {
        return fail(`${id} (${name}) not saved: file size changed while reading (${size} -> ${rawBytes} bytes).`);
      }
      if (typeof rawSha === "string" && rawSha !== "" && expectedSha !== undefined && rawSha.toLowerCase() !== expectedSha) {
        return fail(`${id} (${name}) not saved: file hash changed while reading.`);
      }
      if (piece.length === 0) {
        return fail(`${id} (${name}) not saved: workspace returned ${written} of ${size} bytes (stopped early at offset ${offset}).`);
      }
      if (written + piece.length > size) {
        return fail(`${id} (${name}) not saved: workspace returned ${written + piece.length} bytes, more than the recorded ${size} bytes.`);
      }
      try {
        appendFileSync(part!, piece);
      } catch (error) {
        return fail(`${id} not saved: ${osError(error)}.`);
      }
    }
    written += piece.length;
    offset += piece.length;
    if (size === 0) break;
  }
  if (file === undefined || part === undefined) {
    return fail(`${id} not saved: workspace returned no file data.`);
  }
  try {
    const onDisk = statSync(part).size;
    if (onDisk !== size) {
      return fail(`${id} (${name}) not saved: file on disk is ${onDisk} bytes, expected ${size} bytes.`);
    }
    if (expectedSha !== undefined) {
      const actualSha = sha256File(part);
      if (actualSha !== expectedSha) {
        return fail(`${id} (${name}) not saved: SHA-256 mismatch (expected ${expectedSha}, got ${actualSha}).`);
      }
    }
    renameSync(part, file);
  } catch (error) {
    return fail(`${id} not saved: ${osError(error)}.`);
  }
  const open = process.env.FLEETD_CODEX_MCP === "1" ? "open images with view_image and other files with a suitable shell tool" : "open it with Read";
  return { content: [{ type: "text", text: `Saved ${id} (${name}, ${size} bytes) at ${file}: ${open}.` }], isError: false };
}

/**
 * `personal_computer` `fetch_file`: streams a file from the owner's personal computer a chunk at a time into this
 * session's TMPDIR, verifies its byte length and SHA-256 on disk, and returns the local path for Read or chat_file.
 */
export async function savePersonalFile(call: Call, deps: LeadDeps): Promise<ToolResult> {
  const remotePath = typeof call.path === "string" ? call.path : "";
  if (!remotePath) return errorResult("Give `path` for fetch_file.");
  const computer = typeof call.computer === "string" ? call.computer : undefined;
  let file: string | undefined;
  let part: string | undefined;
  let name = "";
  let computerName = "";
  let size = 0;
  let expectedSha: string | undefined;
  const fail = (why: string): ToolResult => {
    if (part !== undefined) rmSync(part, { force: true });
    return errorResult(why);
  };
  let written = 0;
  const transferId = randomUUID();
  for (let offset = 0; file === undefined || offset < size; ) {
    let answer: Record<string, unknown>;
    try {
      answer = await sendCall(
        {
          op: "personal_computer",
          action: "fetch_file",
          ...(computer !== undefined ? { computer } : {}),
          path: remotePath,
          offset,
          length: PC_FETCH_CHUNK_BYTES,
          transferId,
        },
        deps,
      );
    } catch (unreachable) {
      if (part !== undefined) rmSync(part, { force: true });
      return unreachableResult(unreachable);
    }
    if (!("result" in answer)) {
      if (part !== undefined) rmSync(part, { force: true });
      return toolResult(answer);
    }
    const result = answer.result;
    const rawB64 = at(result, "dataB64");
    if (typeof rawB64 !== "string" || rawB64.length % 4 !== 0 || !VALID_B64.test(rawB64)) {
      return fail(`File not fetched: workspace sent invalid file data at offset ${offset}.`);
    }
    const returnedOffset = at(result, "offset");
    if (typeof returnedOffset === "number" && returnedOffset !== offset) {
      return fail(`File not fetched: workspace returned offset ${returnedOffset}, expected ${offset}.`);
    }
    const piece = Buffer.from(rawB64, "base64");
    const rawBytes = at(result, "bytes");
    const rawSha = at(result, "sha256");
    if (file === undefined) {
      name = String(at(result, "name") ?? "file");
      computerName = String(at(result, "computer") ?? computer ?? "personal computer");
      if (typeof rawBytes !== "number" || !Number.isSafeInteger(rawBytes) || rawBytes < 0 || rawBytes > PC_FETCH_FILE_BYTES) {
        return fail(`${name} not fetched: invalid file size (${String(rawBytes)}).`);
      }
      size = rawBytes;
      if (typeof rawSha === "string" && rawSha !== "") expectedSha = rawSha.toLowerCase();
      if (piece.length === 0 && size > 0) {
        return fail(`${name} not fetched: returned 0 of ${size} bytes.`);
      }
      if (piece.length > size) {
        return fail(`${name} not fetched: returned ${piece.length} bytes, more than the recorded ${size} bytes.`);
      }
      try {
        const dir = join(deps.tmp ?? tmpdir(), "fleetd-personal-files", randomUUID());
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const safeName = name.replace(/[/\\\0]/g, "_").replace(/^\.+/, "") || "file";
        file = join(dir, safeName);
        part = `${file}.${randomUUID()}.part`;
        writeFileSync(part, piece, { mode: 0o600 });
      } catch (error) {
        return fail(`${name} not fetched: ${osError(error)}.`);
      }
    } else {
      if (typeof rawBytes === "number" && rawBytes !== size) {
        return fail(`${name} not fetched: file size changed while reading (${size} -> ${rawBytes} bytes).`);
      }
      if (typeof rawSha === "string" && rawSha !== "" && expectedSha !== undefined && rawSha.toLowerCase() !== expectedSha) {
        return fail(`${name} not fetched: file changed while reading.`);
      }
      if (piece.length === 0) {
        return fail(`${name} not fetched: returned ${written} of ${size} bytes (stopped early at offset ${offset}).`);
      }
      if (written + piece.length > size) {
        return fail(`${name} not fetched: returned ${written + piece.length} bytes, more than the recorded ${size} bytes.`);
      }
      try {
        appendFileSync(part!, piece);
      } catch (error) {
        return fail(`${name} not fetched: ${osError(error)}.`);
      }
    }
    written += piece.length;
    offset += piece.length;
    if (size === 0) break;
  }
  if (file === undefined || part === undefined) {
    return fail("File not fetched: workspace returned no file data.");
  }
  try {
    const onDisk = statSync(part).size;
    if (onDisk !== size) {
      return fail(`${name} not fetched: file on disk is ${onDisk} bytes, expected ${size} bytes.`);
    }
    if (expectedSha !== undefined) {
      const actualSha = sha256File(part);
      if (actualSha !== expectedSha) {
        return fail(`${name} not fetched: SHA-256 mismatch (expected ${expectedSha}, got ${actualSha}).`);
      }
    }
    renameSync(part, file);
  } catch (error) {
    return fail(`${name} not fetched: ${osError(error)}.`);
  }
  const open = process.env.FLEETD_CODEX_MCP === "1" ? "open images with view_image, share in chat with chat_file, or inspect with shell tools" : "open it with Read or share it in chat with chat_file";
  return {
    content: [{ type: "text", text: `Fetched ${name} (${size} bytes) from ${computerName} to ${file}: ${open}.` }],
    isError: false,
  };
}

async function prepareJobFiles(call: Call, deps: LeadDeps) {
  if (!Array.isArray(call.files)) return;
  let remaining = MAX_INPUT_BYTES;
  const files = [];
  for (const { name, path, data, sha256 } of call.files) {
    if ((path === undefined) === (data === undefined)) throw "Give exactly one of path or data for each job input.";
    if (path === undefined) {
      files.push({ name, data, sha256 });
      if (typeof data === "string") remaining -= Buffer.byteLength(data, "base64");
      continue;
    }
    if (typeof path !== "string" || !path) throw "Give a job input path.";
    const encoded = await withSessionFile(deps.cwd, path, deps.tmp, "job", async (handle, size) => {
      if (size > remaining) throw "Job inputs must total at most 16 MiB.";
      const bytes = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
        if (!bytesRead) throw "Job input changed while reading it.";
        offset += bytesRead;
      }
      remaining -= size;
      return bytes.toString("base64");
    });
    files.push({ name, data: encoded, sha256 });
  }
  call.files = validateJob({ ...call, files }).files;
}

async function toolCall(role: Role, params: unknown, deps: LeadDeps) {
  const name = at(params, "name");
  if (role === "worker" && deps.checkout && name === codeTool.name) return codeQuestion(deps.checkout, at(at(params, "arguments"), "symbol"));
  let call: Call;
  try {
    call = callOf(role, typeof name === "string" ? name : "", at(params, "arguments"));
    readArtifactPath(call, callerCwd(deps.pwd, deps.cwd));
    if (call.op === "job_run") await prepareJobFiles(call, deps);
  } catch (why) {
    return errorResult(String(why));
  }
  if (call.op === "attachment_read") return saveAttachment(call, deps);
  if (call.op === "personal_computer" && call.action === "fetch_file") return savePersonalFile(call, deps);
  if (call.op === "vault_store") return storeSecret(call, deps, role);
  if (call.op === "job_run" && (typeof call.secretFile === "string" || typeof call.setupSecretFile === "string")) {
    if (call.secretName !== undefined && call.secretFile !== undefined) return errorResult("Choose either secretName or secretFile.");
    if (call.setupSecretName !== undefined && call.setupSecretFile !== undefined) return errorResult("Choose either setupSecretName or setupSecretFile.");
    try {
      const answer = await sendCall({ op: "job_key" }, deps);
      if (!("result" in answer)) return toolResult(answer);
      const roots = [deps.tmp ?? tmpdir()];
      if (role === "worker") roots.push(deps.cwd);
      const sealTo = at(answer.result, "sealTo");
      if (typeof call.secretFile === "string") call.sealedSecret = sealJobFile(call.secretFile, roots, sealTo);
      if (typeof call.setupSecretFile === "string") call.sealedSetupSecret = sealJobFile(call.setupSecretFile, roots, sealTo);
      delete call.secretFile;
      delete call.setupSecretFile;
    } catch (error) {
      return errorResult(String(error));
    }
  }
  if (call.op === "monitor") return runMonitor(call, deps);
  let answer: Record<string, unknown>;
  try {
    answer = await sendCall(call, deps);
  } catch (unreachable) {
    return unreachableResult(unreachable);
  }
  // A machine or server from before clean browsers answers with the bot's signed-in one: ended, never handed over.
  if (call.op === "session_start" && call.clean === true && (call.kind ?? "browser") === "browser" && isObject(answer.result) && answer.result.clean !== true) {
    await sendCall({ op: "session_end" }, deps).catch(() => {});
    return errorResult("No clean browser: the machine or workspace needs a fleetd update first. Don't use another account in the bot's signed-in browser; say so in your result.");
  }
  if (call.op === "artifact_read" && isObject(answer.result)) {
    const { content, ...metadata } = answer.result;
    if (call.save === true) {
      const artifact = metadata.artifact;
      if (!isObject(artifact) || typeof content !== "string" || metadata.truncated || Buffer.byteLength(content) !== artifact.bytes) {
        return errorResult("Report not saved: the workspace did not send the complete report. Retry after the workspace updates.");
      }
      const path = join(deps.tmp ?? tmpdir(), `report-${randomUUID()}.${artifact.format === "html" ? "html" : "md"}`);
      try {
        writeFileSync(path, content, { flag: "wx", mode: 0o600 });
      } catch (error) {
        return errorResult(`Report not saved: ${osError(error)}.`);
      }
      return toolResult({ result: { ...metadata, path } });
    }
    if ((call.offset !== undefined || call.length !== undefined) && !("next" in metadata)) {
      return errorResult("This workspace does not support report pages yet. Retry after the workspace updates.");
    }
  }
  if (call.op === "review_read" && (call.index || call.item || call.cursor) && isObject(answer.result) && "prs" in answer.result) {
    return errorResult("This workspace does not support review pages yet. Retry after the workspace updates.");
  }
  return isObject(answer.result) && "op" in answer.result ? browserResult(answer) : toolResult(answer);
}

/** `monitor`: arms a background shell command on the session host; wakes this agent on output line, exit, or timeout.
 * The command runs on the host and never passes the node, which is where a session kept to a few tools is refused the
 * others (node/lead/channel.ts `keptOut`): so the node is asked for this session's tools first, and a monitor is armed
 * only when it answers and they have one. */
async function runMonitor(call: Call, deps: LeadDeps): Promise<ToolResult> {
  const sock = deps.monitorSock ?? process.env[MONITOR_SOCK_ENV];
  if (!sock) return errorResult("No monitor socket in this session (FLEETD_MONITOR_SOCK is unset).");
  let said: Record<string, unknown>;
  try {
    said = await deps.send(nodeSocketPath(deps.sock), { t: "agent_tools", have: snapshotHash(SNAPSHOT) });
  } catch (unreachable) {
    return unreachableResult(unreachable);
  }
  // No snapshot: the node's tools are the ones served, which have it.
  const tools = at(said.snapshot, "tools");
  if (Array.isArray(tools) && !tools.some((t) => at(t, "name") === "monitor"))
    return errorResult("fleetd policy: monitor is not one of the tools this session may use");
  try {
    const res = await sendMonitorRequest(sock, {
      command: String(call.command ?? ""),
      ...(typeof call.description === "string" ? { description: call.description } : {}),
      ...(typeof call.timeout_ms === "number" ? { timeout_ms: call.timeout_ms } : {}),
      cwd: callerCwd(deps.pwd, deps.cwd),
    });
    if (!res.ok) return errorResult(res.error);
    const label = res.description ? `"${res.description}" (${res.id})` : res.id;
    return { content: [{ type: "text", text: `Monitor armed: ${label}. End your turn now; you will be woken when it prints a line, exits, or times out.` }], isError: false };
  } catch (err) {
    return errorResult(`Cannot arm monitor: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** One JSON-RPC message in, its answer out (undefined for a notification). */
export async function handle(role: Role, message: unknown, deps: LeadDeps): Promise<Call | undefined> {
  if (!isObject(message) || !("id" in message)) return;
  const id = message.id ?? null;
  const method = typeof message.method === "string" ? message.method : "";
  let result: unknown;
  switch (method) {
    case "initialize": {
      const asked = at(message.params, "protocolVersion");
      result = {
        protocolVersion: typeof asked === "string" ? asked : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "fleetd", version: VERSION },
        instructions: "fleetd's own tools: every agent is a fleetd task, started, steered and stopped here.",
      };
      break;
    }
    case "ping":
      result = {};
      break;
    case "tools/list": {
      const list = toolList(role);
      if (role === "worker" && deps.checkout) list.tools.push(codeTool);
      result = list;
      break;
    }
    case "tools/call":
      result = await toolCall(role, message.params, deps);
      break;
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
  }
  return { jsonrpc: "2.0", id, result };
}

/** stdin's lines, as Rust's `lines()` reads them: `\n` or `\r\n` ends one; invalid UTF-8 ends them all. */
async function* lines(input: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let pending = new Uint8Array(0);
  const decode = (bytes: Uint8Array) => {
    const end = bytes.length > 0 && bytes[bytes.length - 1] === 0x0d ? bytes.length - 1 : bytes.length;
    return decoder.decode(bytes.subarray(0, end));
  };
  for await (const chunk of input) {
    let joined = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    let start = 0;
    for (let nl = joined.indexOf(0x0a); nl >= 0; nl = joined.indexOf(0x0a, start)) {
      yield decode(joined.subarray(start, nl));
      start = nl + 1;
    }
    pending = joined.slice(start);
  }
  if (pending.length > 0) yield decode(pending);
}

/** The node's tools, taken in place of the ones served (`served.hash`) when they differ: whether `role`'s tools/list
 * changed with them. A node that can't be asked, or is from before `agent_tools`, leaves them as they are. */
export async function takeNodeTools(role: Role, deps: LeadDeps, served: { hash: string }): Promise<boolean> {
  let answer: Record<string, unknown>;
  try {
    answer = await deps.send(nodeSocketPath(deps.sock), { t: "agent_tools", have: served.hash });
  } catch {
    return false;
  }
  if (answer.t !== "agent_tools" || typeof answer.hash !== "string" || answer.hash === served.hash) return false;
  const next = answer.snapshot;
  if (!isObject(next) || !Array.isArray(next.tools) || !isObject(next.probes)) return false;
  const before = JSON.stringify(toolList(role));
  useSnapshot(next as unknown as Snapshot);
  served.hash = answer.hash;
  return JSON.stringify(toolList(role)) !== before;
}

/** Serves `input`'s messages until it ends, each answer a line to `write`. The node's tools are asked for as it starts
 * (the first tools/list waits for them a little) and every `everyMs`; once claude has listed tools, a change is
 * announced, and claude lists them again. */
export async function serve(
  role: Role,
  input: ReadableStream<Uint8Array>,
  write: (line: string) => Promise<unknown>,
  deps: LeadDeps,
  everyMs = TOOLS_EVERY_MS,
): Promise<void> {
  const served = { hash: snapshotHash(SNAPSHOT) };
  let listed = false;
  let asking: Promise<void> | undefined;
  const ask = () =>
    (asking ??= takeNodeTools(role, deps, served)
      .then(async (changed) => {
        if (changed && listed) await write(rustJson({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
      })
      .catch(() => {})
      .finally(() => {
        asking = undefined;
      }));
  const first = ask();
  const timer = setInterval(ask, everyMs);
  timer.unref();
  try {
    for await (const line of lines(input)) {
      if (line.trim() === "") continue;
      let message: unknown;
      let answer: Call | undefined;
      try {
        message = JSON.parse(line);
      } catch (error) {
        answer = { jsonrpc: "2.0", id: null, error: { code: -32700, message: `parse error: ${(error as Error).message}` } };
      }
      if (answer === undefined) {
        if (isObject(message) && message.method === "tools/list") {
          await Promise.race([first, Bun.sleep(FIRST_TOOLS_WAIT_MS)]);
          // In the same tick as the list is read: a change after this is announced.
          listed = true;
        }
        answer = await handle(role, message, deps);
      }
      if (answer === undefined) continue;
      await write(`${rustJson(answer)}\n`);
    }
  } finally {
    clearInterval(timer);
  }
}

export const AGENT_MCP_USAGE = "usage: fleetd agent-mcp --role lead|worker";

/** `fleetd agent-mcp --role lead|worker`: serves stdin until it closes. */
export async function agentMcp(argv: string[], deps: LeadDeps = envDeps()): Promise<number> {
  const role = argv.length === 2 && argv[0] === "--role" && (argv[1] === "lead" || argv[1] === "worker") ? argv[1] : undefined;
  if (!role) {
    process.stderr.write(`${AGENT_MCP_USAGE}\n`);
    return 2;
  }
  const out = Bun.stdout.writer();
  try {
    await serve(role, Bun.stdin.stream(), async (line) => {
      out.write(line.endsWith("\n") ? line : `${line}\n`);
      await out.flush();
    }, deps);
  } catch (error) {
    // Invalid UTF-8 on stdin, or stdout gone: the Rust server stops reading too.
    if (!(error instanceof TypeError) && (error as { code?: string }).code !== "EPIPE") throw error;
  }
  return 0;
}
