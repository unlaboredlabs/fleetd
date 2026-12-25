// One live claude process: it owns the child, pumps its stdout and
// stderr through the StreamMapper, writes its stdin, and ends it with the kill ladder.
//
// Kill ladder (Shutdown{grace}):
// 1. If a run is active, write an interrupt `control_request` (claude stops the tool and ends the run with `aborted_*`).
//    Then close stdin: claude exits once it has no run left.
// 2. After `grace`: sweep the session's processes, then SIGTERM claude's process group. claude kills its own tool
//    children on SIGTERM and exits 143.
// 3. After TERM_GRACE_MS more: sweep again, SIGKILL every swept process group and pid, then claude's group.
// 4. Whenever claude exits, for any reason: sweep once more and SIGKILL whatever is left, read the rest of stdout, reap
//    adopted orphans, and only then emit Exited.
// 5. After RESWEEP_AFTER_MS: sweep by the marker again and SIGKILL what it finds, once more if it found anything. A tool
//    mid-`exec` at the first sweep had an empty `/proc/<pid>/environ`, so its marker could not be read.
//
// Latency: each stdout chunk is mapped as soon as it is read; the text deltas of one message read in one chunk go out
// as one Delta, and a delta is never held back waiting for more.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import { join } from "node:path";
import { sendToNode } from "../../../cli/agent_mcp/socket.ts";
import { followJob } from "../../../cli/mac_tool.ts";
import { dispatchMonitor } from "../../monitor_wake.ts";
import { CODE_CHECKOUT, writerBase } from "../../../shared/lean_writer.ts";
import { nowIso } from "../../util.ts";
import { serves } from "../kept.ts";
import { dedupe, descendants, signal, statOf, table, type Proc } from "../procs.ts";
import { sessionCgroups } from "../scope.ts";
import { graceMs, type DecidedBy, type ExitInfo, type RunnerEvent, type SessionCommand } from "./events.ts";
import type { PermissionDecision, RunUsage, SendMode, ThreadItem } from "../../../shared/sessions.ts";
import { readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { classify } from "./failure.ts";
import { StreamMapper, systemNow, type Now } from "./mapper.ts";
import { separateLeadInputs } from "./lead_inputs.ts";
import { decodeLine } from "./protocol.ts";
import { AcpDriver, type AcpOut, type AcpSpec, type Classify } from "./acp.ts";
import { opencodeDriver, type OpencodeSession, writeSettings } from "./opencode.ts";
import { fenceEnv } from "../opencode_spec.ts";
import { opencodeRelay, type OpencodeRelay } from "./opencode_relay.ts";
import { coldStart } from "./cold.ts";
import { withoutRefused } from "./refused.ts";
import { reap, SESSION_MARKER, sweep, sweepMarked, track, untrack, watchDetached } from "./reaper.ts";
import { ACP_ENV, FLEETD } from "../antigravity_spec.ts";
import { COLD_COMPACT_ENV } from "../claude/compact.ts";
import { geminiRelay } from "./gemini_relay.ts";
import { grokRelay } from "./grok_relay.ts";
import { SIGNIN_FILE, signinSecrets } from "../grok_spec.ts";
import { Masker } from "../../mask.ts";
import { writeAtomic } from "../../secrets/files.ts";
import { keyFileOf } from "../../actions/accounts.ts";
import { connectionKey } from "../../actions/connections.ts";
import { sessionVariables } from "../../actions/tool_options.ts";
import { type CodexSpec, DEFAULT_ENDPOINT, SPEC_ENV } from "../codex_spec.ts";
import { CodexDriver } from "./codex.ts";
import { attachedImages } from "./attached_images.ts";
import { openaiRelay } from "./openai_relay.ts";
import { claudeRelay } from "./claude_relay.ts";
import { revision, WriterRecord } from "./writer_record.ts";
import { usageTags } from "../usage_tags.ts";
import { liveSessionMasker, loadSessionMasker } from "../../mask_output.ts";
import { HostMonitors, MONITOR_DEFAULT_MS, MONITOR_MAX_MS, MONITOR_PACE_MS, MONITOR_SOCK_ENV } from "./monitor.ts";
import {
  gitHead,
  inspectUnpushed,
  isWriterSession,
  MAX_UNPUSHED_SESSION,
  runningCheckMonitor,
  syntheticMonitorItem,
  unpushedWakeMessage,
} from "./unpushed.ts";

export { ACP_ENV };

// A queued wake can become part of a model handoff verbatim. Only a fresh Git check
// at delivery can supply the count and commit.
const PUSH_RECHECK = "fleetd: Check whether this branch still needs a push.";

/** From SIGTERM to SIGKILL. */
export const TERM_GRACE_MS = 5_000;
/** After claude exited, how long the rest of stdout may take (a descendant that held the pipe is killed by then). */
const DRAIN_MS = 2_000;
/** How long to wait for killed orphans to be reaped. */
const REAP_MS = 5_000;
/** From the sweep at the exit to the next one, and between the later ones. */
const RESWEEP_AFTER_MS = 1_000;
/** Sweeps after the one at the exit, at most: each after the first only when the one before found something. */
const RESWEEPS = 2;

type Phase = "running" | "closing" | "terming" | "killed";
const warn = (message: string) => process.stderr.write(`${nowIso()} WARN ${message}\n`);

/** Splits a byte stream into lines (without `\n` and trailing `\r`s), decoded lossily as UTF-8. */
class Lines {
  #rest: Buffer | undefined;
  #decoder = new TextDecoder();
  push(chunk: Buffer): string[] {
    let buf = this.#rest ? Buffer.concat([this.#rest, chunk]) : chunk;
    const out: string[] = [];
    let nl: number;
    while ((nl = buf.indexOf(10)) >= 0) {
      out.push(this.#line(buf.subarray(0, nl)));
      buf = buf.subarray(nl + 1);
    }
    this.#rest = buf.length ? Buffer.from(buf) : undefined;
    return out;
  }
  end(): string[] {
    const rest = this.#rest;
    this.#rest = undefined;
    return rest ? [this.#line(rest)] : [];
  }
  #line(bytes: Buffer): string {
    let end = bytes.length;
    while (end > 0 && (bytes[end - 1] === 13 || bytes[end - 1] === 10)) end--;
    return this.#decoder.decode(bytes.subarray(0, end));
  }
}

export type Session = {
  pid: number;
  command(cmd: SessionCommand): void;
  /** Tells the agent why its command ended, where its tool reads no note of that (./memory.ts): claude's hook does. */
  tell(words: string): void;
  /** Nobody will read its events any more: end it, sweep included. */
  close(): void;
};

/** What speaks the agent's stdio: Claude stream-json, Antigravity ACP or Codex app-server. Each call gives the events it
 * produced and the lines to write to the agent. */
export type Driver = {
  start(): Out;
  /** One stdout line; undefined when it isn't the agent's protocol (a warning printed to stdout). */
  line(raw: string, now: Now): Out | undefined;
  send(runId: string, text: string, mode: SendMode, images?: string[], leadGroup?: string): Out;
  stop(): Out;
  /** Undefined when the send can no longer be withdrawn. */
  withdraw(runId: string): Out | undefined;
  /** Undefined when the agent no longer waits for the answer. */
  answer(requestId: string, decision: PermissionDecision, by: DecidedBy | undefined, now: Now): Out | undefined;
  hasOpenRun(): boolean;
  /** Claude: it summarizes its context between turns, which a shutdown cuts like a turn. */
  summarizing?(): boolean;
  /** ACP: when a turn the agent woke into by itself ends unless it says more (epoch ms), and that end, due by `now`. */
  quietAt?(): number | undefined;
  quiet?(now: Now): Out | undefined;
  /** What a shutdown writes before it closes stdin. */
  interrupt(): unknown[];
  stopping(): void;
  stderr(line: string): void;
  stderrTail(): string;
  exited(exit: ExitInfo, now: Now): RunnerEvent[];
};
type Out = AcpOut;

/** Claude's mapper as a Driver. */
export function claudeDriver(mapper: StreamMapper): Driver {
  const only = (replies: unknown[]): Out => ({ events: [], replies });
  return separateLeadInputs({
    start: () => only([]),
    line: (raw, now) => {
      const decoded = decodeLine(raw);
      return decoded ? mapper.feed(decoded, now) : undefined;
    },
    send: (runId, text, mode) => only(mapper.send(runId, text, mode, systemNow())),
    stop: () => only(mapper.stop()),
    withdraw: (runId) => {
      const input = mapper.withdraw(runId);
      return input ? only([input]) : undefined;
    },
    answer: (requestId, decision, by, now) => {
      const input = mapper.answer(requestId, decision, by, now);
      return input ? only([input]) : undefined;
    },
    hasOpenRun: () => mapper.hasOpenRun(),
    interrupt: () => [mapper.interrupt()],
    stopping: () => mapper.stopping(),
    stderr: (line) => mapper.stderr(line),
    stderrTail: () => mapper.stderrTail(),
    exited: (exit, now) => mapper.exited(exit, now),
    summarizing: () => mapper.compactingQuietly(),
  }, runId => mapper.interruptCold(runId), {
    start: () => mapper.compactQuietly(),
    running: () => mapper.compactingQuietly(),
    cut: () => mapper.cutQuiet(),
  });
}

/** The ACP driver of the spec `FLEETD_ACP` names (../antigravity.ts), resuming the conversation its state file keeps. */
export function acpDriver(sessionId: string, spec: AcpSpec, monitorSock: string, env = process.env, opencode?: OpencodeRelay): Driver {
  const mask = spec.authMethod === "cached_token" && env.GROK_HOME
    ? grokOutput(env.GROK_AUTH_PATH ?? join(env.GROK_HOME, SIGNIN_FILE)) : (line: string) => line;
  // Give fleetd's own agent-mcp the Monitor socket
  // explicitly on session/new and session/resume. It doesn't exist yet when the node writes the ACP spec.
  for (const entry of spec.mcpServers) {
    const server = entry as { name: string; args?: string[]; env?: { name: string; value: string }[] };
    if (server.name !== FLEETD || !server.args?.includes("agent-mcp")) continue;
    server.env = [...(server.env ?? []).filter((v) => v.name !== MONITOR_SOCK_ENV), { name: MONITOR_SOCK_ENV, value: monitorSock }];
  }
  let resume: string | undefined;
  try {
    resume = readFileSync(spec.stateFile, "utf8").trim() || undefined;
  } catch {}
  const promptShaFile = `${spec.stateFile}.prompt-sha`;
  let lastPromptSha: string | undefined;
  try {
    lastPromptSha = readFileSync(promptShaFile, "utf8").trim() || undefined;
  } catch {}
  const make = (spec: AcpSpec, reads: Classify) => agentDriver(new AcpDriver(
    spec,
    resume,
    reads,
    (id) => writeFileSync(spec.stateFile, id),
    warn,
    sessionId,
    lastPromptSha,
    (sha) => writeFileSync(promptShaFile, sha),
  ), mask);
  return separateLeadInputs(opencode ? opencodeDriver(spec as OpencodeSession, opencode, make) : make(spec, classify));
}

function agentDriver(acp: AcpDriver, mask: (line: string) => string): Driver {
  return {
    start: () => acp.start(),
    line: (raw, now) => acp.line(mask(raw), now),
    send: (runId, text, mode) => acp.send(runId, text, mode, systemNow()),
    stop: () => acp.stop(systemNow()),
    withdraw: (runId) => acp.withdraw(runId),
    answer: (requestId, decision, by, now) => acp.answer(requestId, decision, by, now),
    hasOpenRun: () => acp.hasOpenRun(),
    quietAt: () => acp.quietAt(),
    quiet: (now) => acp.quiet(now),
    interrupt: () => acp.interrupt(),
    stopping: () => acp.stopping(),
    stderr: (line) => acp.stderr(mask(line)),
    stderrTail: () => acp.stderrTail(),
    exited: (exit, now) => acp.exited(exit, now),
  };
}

function grokOutput(path: string) {
  const masker = new Masker();
  let revision: string | undefined;
  return (line: string) => {
    try {
      const file = statSync(path, { throwIfNoEntry: false, bigint: true });
      const current = file && `${file.ino}:${file.mtimeNs}`;
      if (current && revision !== current) {
        const secrets = signinSecrets(readFileSync(path, "utf8"));
        if (secrets.length) {
          masker.and(new Masker(secrets));
          revision = current;
        }
      }
    } catch {}
    return masker.text(line);
  };
}

/** Attach the current host's socket on every start and resume. It belongs to fleetd's worker MCP only,
 * never the bot's additional servers. Keep both the thread id and the app-server home across restarts. */
function codexDriver(sessionId: string, spec: CodexSpec, monitorSock: string, checkout?: string, record?: WriterRecord): Driver {
  const servers = spec.config.mcp_servers as Record<string, { args?: string[]; env?: Record<string, string> }>;
  const own = servers[FLEETD];
  if (own?.args?.includes("agent-mcp")) {
    own.env = { ...own.env, [MONITOR_SOCK_ENV]: monitorSock, FLEETD_CODEX_MCP: "1" };
    if (checkout) own.env[CODE_CHECKOUT] = checkout;
    if (process.env.TMPDIR) own.env.TMPDIR = process.env.TMPDIR;
  }
  let resume: string | undefined;
  try {
    resume = readFileSync(spec.stateFile, "utf8").trim() || undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (resume) record?.resume();
  // A replacement process takes over the same queue. Consume its pass count once so an
  // unrelated cold resume doesn't inherit it.
  const passesFile = `${spec.stateFile}.passes`;
  let previous = 0;
  try {
    previous = Number(readFileSync(passesFile, "utf8")) || 0;
    unlinkSync(passesFile);
  } catch {}
  return new CodexDriver({ ...spec, record }, resume, (id) => writeAtomic(spec.stateFile, id), sessionId, {
    previous,
    keep: (count) => {
      try { writeAtomic(passesFile, String(count)); } catch { warn("could not carry the wake queue's pass count to the replacement Codex"); }
    },
  });
}

/** Starts the agent as `program args…` with this process's environment and working directory, `marker` set on it, and
 * hands each of its events to `onEvent`, Exited last. A launch spec selects ACP or Codex, otherwise Claude.
 * Rejects when it didn't start (`code` ENOENT: not there). */
export async function startSession(program: string, given: string[], sessionId: string, marker: string, onEvent: (event: RunnerEvent) => void, mapper?: StreamMapper): Promise<Session> {
  const { [SPEC_ENV]: codexSpec, [ACP_ENV]: acpSpec, FLEETD_MASK_HOME: maskHome, FLEETD_MASK_PROJECT: maskProject, FLEETD_MASK_ORDER: maskOrder, FLEETD_USAGE_BOT: usageBotId, ...env } = process.env;
  const tags = usageBotId ? usageTags(usageBotId, sessionId) : undefined;
  const liveMask = !acpSpec && (codexSpec || maskOrder) && maskHome && maskProject && env.CLAUDE_ENV_FILE
    ? liveSessionMasker(maskHome, maskProject, maskOrder, env.CLAUDE_ENV_FILE) : undefined;
  // A claude resumes without the turns the model refused at its conversation's end, which it would send again.
  const args = acpSpec || codexSpec ? given : withoutRefused(env, given, process.cwd(), (line) => process.stderr.write(`${nowIso()} INFO ${line}\n`));
  const spec = acpSpec ? (JSON.parse(readFileSync(acpSpec, "utf8")) as AcpSpec) : undefined;
  // OpenCode's environment has no variables' file: only its commands get it, by the spec.
  const masker = !liveMask && maskProject ? loadSessionMasker(maskHome ?? "", maskProject, maskOrder || undefined, env.CLAUDE_ENV_FILE ?? spec?.opencode?.commands.file) : undefined;
  // The variables its tool itself starts with stay the same while it runs.
  if (maskHome) (liveMask?.() ?? masker)?.and(new Masker(sessionVariables(join(maskHome, "sessions", sessionId))));
  const codex = codexSpec ? (JSON.parse(readFileSync(codexSpec, "utf8")) as CodexSpec) : undefined;
  const cwd = codex?.cwd ?? spec?.cwd ?? process.cwd();
  const prompt = args.indexOf("--append-system-prompt-file");
  const system = codex?.systemPrompt ?? (prompt >= 0 ? readFileSync(args[prompt + 1]!, "utf8") : undefined);
  delete env[CODE_CHECKOUT];
  const base = writerBase(system);
  let record: WriterRecord | undefined;
  if (!spec && base && isWriterSession(cwd, env)) {
    env[CODE_CHECKOUT] = cwd;
    if (env.TMPDIR) {
      const file = env.FLEETD_WRITER_CHECKPOINT ?? join(env.TMPDIR, `writer-${sessionId}.json`);
      record = new WriterRecord(file, join(env.TMPDIR, `logs-${sessionId}`), () => revision(cwd, base), liveMask ?? masker);
      if (args.includes("--resume")) record.resume();
      delete env[COLD_COMPACT_ENV];
    }
  }
  // A linked node's host can read the current key directly. Don't keep using a revoked key or send a
  // replacement to the old endpoint. Boxes use their own host-only credential delivery channel.
  const currentKey = codex?.apiKey && maskHome ? () => {
    try {
      const saved = keyFileOf(maskHome, "openai");
      if (saved && saved.endpoint === (codex.endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, "")) return saved.value;
    } catch {}
    return undefined;
  } : undefined;
  let live: Live | undefined;
  const opencode = spec?.opencode ? opencodeRelay(spec.opencode, masker, maskHome ? () => connectionKey(maskHome, spec.opencode!.connection.id) : undefined, (soFar) => live?.writing(soFar)) : undefined;
  if (opencode) writeSettings(spec as OpencodeSession, opencode);
  const relay = opencode ?? (codex ? openaiRelay(codex, env, liveMask ?? masker, currentKey, tags, record)
    : spec?.agent === "grok" && spec.authMethod === "cached_token" ? undefined
    : spec?.agent === "grok" ? grokRelay(spec, env, masker, tags, maskHome ? () => keyFileOf(maskHome, "xai") : undefined)
    : spec ? await geminiRelay(spec, env, undefined, masker, tags)
      : claudeRelay(env, liveMask ?? masker, args, tags, record));
  const monitors = new HostMonitors({
    env,
    marker,
    cwd,
    onWake: (text) => live?.wakeFromMonitor(text),
    macLogs: env.FLEETD_THREAD_ID === sessionId && env.FLEETD_NODE_SOCK
      ? (job, output) => followJob(job, true, undefined, undefined, output)
      : undefined,
    onAllEnded: () => live?.monitorsEnded(),
  });
  const driver = codex
    ? codexDriver(sessionId, codex, monitors.sockPath, env[CODE_CHECKOUT], record)
    : spec
      ? acpDriver(sessionId, spec, monitors.sockPath, env, opencode)
      : claudeDriver(mapper ?? new StreamMapper(sessionId, classify, warn, ...coldStart(env, args, process.cwd()), args.includes("--resume")));
  const child = spawn(program, args, {
    env: { ...env, [SESSION_MARKER]: marker, [MONITOR_SOCK_ENV]: monitors.sockPath, ...(spec?.opencode ? fenceEnv(spec.opencode.home) : {}) },
    stdio: ["pipe", "pipe", "pipe"],
    // A group of its own, so the ladder signals the agent's whole group and never the host's.
    detached: true,
  });
  child.once("exit", () => {
    monitors.stop();
    relay?.stop();
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", (error) => {
      monitors.stop();
      relay?.stop();
      reject(error);
    });
  });
  live = new Live(sessionId, child, marker, driver, monitors, cwd, env, onEvent, record);
  return live.handle(!codex && !spec);
}

class Live {
  readonly pid: number;
  #phase: Phase = "running";
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Ends the turn the agent woke into by itself once it goes quiet (Driver `quietAt`). */
  #quietTimer: ReturnType<typeof setTimeout> | undefined;
  /** Everything any sweep of this session found, killed again at the exit. */
  #swept: Proc[] = [];
  readonly #allowed: (p: Proc) => boolean;
  #queue: RunnerEvent[] = [];
  #pendingDelta: { Delta: { message_id: string; append: string } } | undefined;
  #stdinOpen = true;
  #eventsOpen = true;
  #out = new Lines();
  #err = new Lines();
  #ended = 0;
  #endedWaiter: (() => void) | undefined;
  readonly #spawnId = randomUUID().slice(0, 8);
  #monitorSeq = 0;
  #monitorWakes = Promise.resolve();
  #monitorEpoch = 0;
  #lastMonitor = 0;
  // A queued wake still owns the next turn until the hub sends it back.
  #pendingWakes = new Set<number>();
  // Background processes still running, and the ended ones no wake has told yet (`#tellEnded`): `line` goes when stopped.
  #detached = 0;
  #endedDetached: { id: string; line: string | undefined }[] = [];
  #endedTimer: ReturnType<typeof setTimeout> | undefined;
  #endedToldMs = 0;
  readonly #nodeSocket: string | undefined;
  readonly #taskMonitors: boolean;
  readonly #bench: boolean;
  readonly #writer: boolean;
  readonly #sessionStartHead: string | undefined;
  #claudeWatches = new Map<string, number>();
  /** The harness's own background commands the agent waits on, by call (`#releaseServers`). */
  #waits = new Map<string, ThreadItem>();
  #askedLeadInRun = false;
  #ranShell = false;
  #runId: string | undefined;
  #lastUnpushedHead: string | undefined;
  #unpushedTotal = 0;

  constructor(
    readonly sessionId: string,
    readonly child: ChildProcess,
    readonly marker: string,
    readonly mapper: Driver,
    readonly monitors: HostMonitors,
    readonly cwd: string,
    env: Record<string, string | undefined>,
    readonly onEvent: (event: RunnerEvent) => void,
    readonly record?: WriterRecord,
  ) {
    this.pid = child.pid!;
    this.#allowed = sessionCgroups(new Set([sessionId]));
    this.#nodeSocket = env.FLEETD_THREAD_ID === sessionId ? env.FLEETD_NODE_SOCK : undefined;
    this.#taskMonitors = env.FLEETD_TASK_MONITORS === "1";
    this.#bench = env.FLEETD_BENCH_GATE === "1";
    this.#writer = !this.#bench && isWriterSession(cwd, env);
    this.#sessionStartHead = this.#writer ? gitHead(cwd) : undefined;
    track(this.pid);
    child.on("error", (e) => warn(`claude: ${e.message}`));
    child.stdin!.on("error", () => {});
    child.stdout!.on("data", (chunk: Buffer) => this.#stdout(this.#out.push(chunk)));
    child.stderr!.on("data", (chunk: Buffer) => this.#stderr(this.#err.push(chunk)));
    const ended = () => {
      this.#ended++;
      this.#endedWaiter?.();
    };
    child.stdout!.once("end", () => (this.#stdout(this.#out.end()), ended()));
    child.stderr!.once("end", () => (this.#stderr(this.#err.end()), ended()));
    child.stdout!.once("error", ended);
    child.stderr!.once("error", ended);
    child.once("exit", (code, sig) => void this.#exited(code, sig));
  }

  handle(readsNote: boolean): Session {
    this.#take(this.mapper.start());
    return { pid: this.pid, command: (cmd) => this.#command(cmd), tell: (words) => readsNote || this.wakeFromMonitor(words), close: () => this.#close() };
  }

  #stdout(lines: string[]): void {
    for (const line of lines) {
      const mapped = this.mapper.line(line, systemNow());
      if (mapped) this.#take(mapped);
      else if (line.trim()) {
        // Not stream-json (a warning printed to stdout): keep it with stderr, where a failure shows it.
        this.mapper.stderr(line);
      }
    }
    this.#armQuiet();
    this.#deliver();
  }

  /** Arms the end of a turn the agent woke into by itself for when it is due, again on each line the agent sends. */
  #armQuiet(): void {
    clearTimeout(this.#quietTimer);
    const at = this.mapper.quietAt?.();
    if (at === undefined || this.#phase !== "running") return;
    this.#quietTimer = setTimeout(() => {
      const out = this.mapper.quiet?.(systemNow());
      if (out) this.#take(out);
      this.#armQuiet();
      this.#deliver();
    }, Math.max(0, at - Date.now()));
  }

  /** The model is still writing its answer: the open run's tokens so far go out, which the hub counts as progress. */
  writing(usage: RunUsage): void {
    if (this.#runId === undefined || !this.mapper.hasOpenRun()) return;
    this.#push([{ Usage: { run_id: this.#runId, usage } }]);
    this.#deliver();
  }

  /** Writes a driver's lines and queues its events. */
  #take(out: Out): boolean {
    let wrote = true;
    for (const reply of out.replies) wrote = this.#write(reply) && wrote;
    this.#push(out.events);
    if (out.wake) this.wakeFromMonitor(out.wake);
    if (out.close) this.#endInput();
    return wrote;
  }

  #stderr(lines: string[]): void {
    for (const line of lines) this.mapper.stderr(line);
  }

  #command(cmd: SessionCommand): void {
    if (cmd === "Interrupt") {
      this.#monitorEpoch++;
      this.#pendingWakes.clear();
      for (const ended of this.#endedDetached) ended.line = undefined;
      this.#take(this.mapper.stop());
    } else if ("Send" in cmd) {
      const { run_id, mode } = cmd.Send;
      let text = cmd.Send.text;
      // A reply can be lost after the hub dispatched this wake. The local fallback and the
      // node's Send share the id. Wakes from this host are serialized in sequence order.
      const own = `${this.sessionId}-monitor-${this.#spawnId}-`;
      if (run_id.startsWith(own)) {
        const seq = Number(run_id.slice(own.length));
        if (seq <= this.#lastMonitor) return;
        this.#lastMonitor = seq;
        for (const pending of this.#pendingWakes) {
          if (pending > seq) break;
          this.#pendingWakes.delete(pending);
        }
      }
      if (this.#writer && run_id.startsWith(`${this.sessionId}-monitor-`) && text === PUSH_RECHECK) {
        // A push or a train rebase can land while earlier wakes take their turns. Settle
        // the hub's run without sending the writer a stale prompt or starting another turn.
        const found = this.#inspectUnpushed(true);
        if (found?.kind !== "unpushed") {
          const ended = { RunEnded: { run_id, outcome: { Completed: { text: "" } }, usage: null } };
          if (found) this.#handleRunEnded(ended); // A check started in the meantime and needs a Monitor.
          else this.#queue.push(ended);
          return this.#deliver();
        }
        this.#lastUnpushedHead = found.headSha;
        text = unpushedWakeMessage(found);
      }
      // stdin closed: the run can never start, and ends with the exit like any other open run.
      this.record?.start(text);
      if (!this.#take(this.mapper.send(run_id, text, mode, this.mapper instanceof CodexDriver ? attachedImages(this.cwd, text) : undefined, cmd.Send.leadGroup))) warn(`send ${run_id} after stdin closed`);
    } else if ("Withdraw" in cmd) {
      const out = this.mapper.withdraw(cmd.Withdraw.run_id);
      if (!out || !this.#take(out)) this.#push([{ Withdrawn: { run_id: cmd.Withdraw.run_id, cancelled: false, by_stop: false } }]);
    } else if ("Answer" in cmd) {
      const { request_id, decision, by } = cmd.Answer;
      const out = this.mapper.answer(request_id, decision, by ?? undefined, systemNow());
      if (out) this.#take(out);
      else warn(`answer to ${request_id}, which the agent no longer waits for`);
    } else if ("Shutdown" in cmd) this.#shutdown(graceMs(cmd.Shutdown.grace));
    this.#deliver();
  }

  wakeFromMonitor(text: string): void {
    if (this.#phase !== "running") return;
    const seq = ++this.#monitorSeq;
    const wake = `${this.#spawnId}-${seq}`;
    const epoch = this.#monitorEpoch;
    this.#pendingWakes.add(seq);
    this.#monitorWakes = this.#monitorWakes.then(async () => {
      const current = () => this.#phase === "running" && epoch === this.#monitorEpoch;
      if (!current()) return;
      const socket = this.#nodeSocket;
      if (socket && await dispatchMonitor(this.sessionId, this.cwd, wake, text,
        (frame) => sendToNode(socket, { t: "lead_call", ...frame }, 35_000, 2_000), this.#taskMonitors ? current : undefined)) return;
      this.#pendingWakes.delete(seq);
      if (this.#taskMonitors || this.#bench || !current()) return;
      this.#command({ Send: { run_id: `${this.sessionId}-monitor-${wake}`, text, mode: "plain" } });
    });
  }

  monitorsEnded(): void {
    if (this.#phase !== "running") return;
    this.#push([{ WatchEnded: { tool_use_id: "*" } }]);
    this.#deliver();
  }

  #close(): void {
    this.monitors.stop();
    this.#eventsOpen = false;
    this.#queue = [];
    this.#pendingDelta = undefined;
    this.#shutdown(0);
  }

  /** The agent can take no turn: its input closes, and the ladder ends it if it doesn't exit. Unlike a shutdown, a run
   * still open fails with the agent's words at the exit, not as one somebody stopped. */
  #endInput(): void {
    if (this.#phase !== "running") return;
    this.#stdinOpen = false;
    this.child.stdin!.end();
    this.#phase = "closing";
    this.#timer = setTimeout(() => this.#escalate(), TERM_GRACE_MS);
  }

  #shutdown(grace: number): void {
    this.monitors.stop();
    if (this.#phase !== "running") return;
    if (this.mapper.hasOpenRun() || this.mapper.summarizing?.()) for (const line of this.mapper.interrupt()) this.#write(line);
    this.mapper.stopping();
    this.#stdinOpen = false;
    this.child.stdin!.end();
    this.#phase = "closing";
    this.#timer = setTimeout(() => this.#escalate(), grace);
  }

  #escalate(): void {
    // The sweep comes before the signal: once claude is gone its children can no longer be found by ppid.
    this.#swept = dedupe([...this.#swept, ...sweep(this.pid, this.marker)]);
    // claude's own group. Its pid can't be reused before the session reaps it.
    const group = (sig: NodeJS.Signals) => {
      if (process.platform === "linux") {
        const root = statOf(this.pid);
        if (root) signal([root, ...this.#swept.filter((p) => p.pgid === this.pid)], sig, this.#allowed);
        return;
      }
      if (this.pid > 1)
        try {
          process.kill(-this.pid, sig);
        } catch {}
    };
    if (this.#phase === "closing") {
      group("SIGTERM");
      this.#phase = "terming";
      this.#timer = setTimeout(() => this.#escalate(), TERM_GRACE_MS);
    } else if (this.#phase === "terming") {
      signal(this.#swept, "SIGKILL", this.#allowed);
      group("SIGKILL");
      this.#phase = "killed";
    }
  }

  /** False when stdin is already closed. */
  #write(input: unknown): boolean {
    if (!this.#stdinOpen) return false;
    this.child.stdin!.write(`${JSON.stringify(input)}\n`);
    return true;
  }

  #push(events: RunnerEvent[]): void {
    for (const event of events) {
      if (typeof event === "object" && "Delta" in event) {
        const held = this.#pendingDelta;
        if (held && held.Delta.message_id === event.Delta.message_id) held.Delta.append += event.Delta.append;
        else {
          this.#flushDelta();
          this.#pendingDelta = { Delta: { ...event.Delta } };
        }
      } else {
        this.#flushDelta();
        this.record?.observe(event);
        if (typeof event === "object" && "RunEnded" in event) {
          this.#handleRunEnded(event);
          continue;
        }
        this.#queue.push(event);
        this.#observeEvent(event);
      }
    }
  }

  #observeEvent(event: RunnerEvent): void {
    if (typeof event !== "object" || event === null) return;
    if ("RunStarted" in event) {
      this.#runId = event.RunStarted.run_id;
      this.#askedLeadInRun = false;
      this.#ranShell = false;
      return;
    }
    if ("WatchEnded" in event) {
      if (event.WatchEnded.tool_use_id !== "*") this.#unwatch(event.WatchEnded.tool_use_id);
      return;
    }
    if ("Item" in event) {
      const item = event.Item;
      if (item.status !== "completed") return;
      if (item.kind.type === "tool") {
        if (item.kind.toolName === "mcp__fleetd__ask_lead" || item.kind.toolName === "ask_lead") {
          this.#askedLeadInRun = true;
        } else if (item.kind.toolName === "mcp__fleetd__monitor" && !this.monitors.hasActive()) {
          // A fast command can exit (WatchEnded "*") before the agent reports the call completed. The node
          // records the watch on this item, so close it after the item too or a restart reports a lost Monitor.
          this.#queue.push({ WatchEnded: { tool_use_id: item.id } });
        } else if (item.kind.toolName === "Monitor") {
          const input = (item.kind.input ?? {}) as { timeout_ms?: unknown };
          const ms =
            typeof input.timeout_ms === "number" && Number.isFinite(input.timeout_ms) && input.timeout_ms >= 0
              ? Math.min(Math.round(input.timeout_ms), MONITOR_MAX_MS)
              : MONITOR_DEFAULT_MS;
          this.#claudeWatches.set(item.id, Date.now() + ms + 60_000);
        }
      } else if (item.kind.type === "command") {
        // One nothing waits on, a server left up, wakes nobody: a writer's commits are still looked at.
        if (!item.kind.background) this.#ranShell = true;
        else if (!item.kind.waitForExit) this.#unwatch(item.id);
        else {
          this.#claudeWatches.set(item.id, Date.now() + MONITOR_MAX_MS + 60_000);
          this.#waits.set(item.id, item);
        }
      }
    }
  }

  #unwatch(id: string): void {
    this.#claudeWatches.delete(id);
    this.#waits.delete(id);
  }

  /** A server the agent started with its harness's own background command (Claude's `run_in_background`, agy's
   * `IsDaemon`) is no wait either, once it is up: its call is told again as one still running that nothing waits on.
   * Only when all the harness has started since the first such call are servers: which process is which call's can't be
   * told, a shell having become its last command and `bun` or a script its full path, and beside a test run it waits. */
  #releaseServers(): void {
    const waits = [...this.#waits.values()];
    if (waits.length === 0 || process.platform !== "linux") return;
    // In seconds since boot, as a process's start (in hundredths), and a little before: the call is heard of late.
    const first = Math.min(...waits.map((item) => Date.parse(item.startedAt)));
    const since = Number.parseFloat(readFileSync("/proc/uptime", "utf8")) - (Date.now() - first) / 1000 - 2;
    const started = descendants(table(), this.pid).filter((p) => !p.zombie && (p.start ?? 0) / 100 >= since);
    const pids = new Set(started.map((p) => p.pid));
    const roots = started.filter((p) => !pids.has(p.ppid));
    if (roots.length < waits.length || !roots.every((p) => serves(p.pid))) return;
    for (const item of waits) {
      if (item.kind.type !== "command") continue;
      const { waitForExit: _, ...kind } = item.kind;
      this.#push([{ Item: { ...item, kind, updatedAt: nowIso() } }]);
    }
  }

  #hasActiveWatch(nowMs: number): boolean {
    for (const [id, until] of this.#claudeWatches) {
      if (until <= nowMs) this.#claudeWatches.delete(id);
    }
    return this.#pendingWakes.size > 0 || this.#endedDetached.length > 0 || this.monitors.hasActive() || this.#claudeWatches.size > 0;
  }

  /** One wake for every background process that ended since the last. */
  #tellEnded(): void {
    const ended = this.#endedDetached.splice(0);
    if (this.#phase !== "running") return;
    this.#push(ended.map(({ id }) => ({ WatchEnded: { tool_use_id: id } })));
    this.#deliver();
    const lines = ended.flatMap(({ line }) => line ?? []);
    if (lines.length === 0) return;
    this.#endedToldMs = Date.now();
    this.wakeFromMonitor(lines.join("\n"));
  }

  #watchDetached(runId: string): void {
    const epoch = this.#monitorEpoch;
    const id = (child: Proc) => `detached-${child.pid}-${child.start}`;
    const title = (child: Proc) => `Background process ${child.pid}`;
    const jobs = watchDetached(this.marker, (child, status) => {
      this.#detached--;
      const signal = status & 127;
      const reason = signal ? `killed (signal ${signal})` : `exited (code ${status >> 8})`;
      this.#endedDetached.push({ id: id(child), line: epoch === this.#monitorEpoch ? `${title(child)} ${reason}.` : undefined });
      // Those that end in one look go together, and while others still run a wake goes at most once a minute, as a
      // Monitor's lines do: each wake is a turn over the whole conversation.
      clearTimeout(this.#endedTimer);
      this.#endedTimer = setTimeout(() => this.#tellEnded(), this.#detached === 0 ? 0 : Math.max(0, this.#endedToldMs + MONITOR_PACE_MS - Date.now()));
    });
    this.#detached += jobs.length;
    const at = nowIso();
    for (const child of jobs) {
      this.#push([{ Item: {
        id: id(child), runId, status: "completed", title: title(child), startedAt: at, completedAt: at, updatedAt: at,
        // A server it leaves up is no wait: it never ends by itself, and its lead is told the agent is done.
        kind: { type: "command", command: title(child), background: true, ...(serves(child.pid) ? {} : { waitForExit: true }) },
      } }]);
    }
  }

  #inspectUnpushed(recheck = false) {
    return this.#writer && !this.#hasActiveWatch(Date.now()) ? inspectUnpushed({
      cwd: this.cwd,
      sessionStartHead: recheck ? undefined : this.#sessionStartHead,
      sessionPid: this.pid,
      marker: this.marker,
    }) : undefined;
  }

  /** Prevents a writer from ending a turn with a running background pre-push check or unpushed local commits and no
   * armed wake: either arms a host monitor on the running check, or resumes the writer immediately to push first. */
  #handleRunEnded(event: Extract<RunnerEvent, { RunEnded: unknown }>): void {
    const body = event.RunEnded;
    const completed = typeof body.outcome === "object" && "Completed" in body.outcome;
    const untold = body.untold_watches?.length ?? 0;
    const askedLead = this.#askedLeadInRun;
    this.#askedLeadInRun = false;

    if (this.#phase !== "running" || !completed || untold > 0 || this.mapper.hasOpenRun()) {
      this.#queue.push(event);
      return;
    }

    this.#releaseServers();
    const found = this.#inspectUnpushed();
    if (this.#ranShell && !this.#bench && !this.monitors.hasActive() && found?.kind !== "running_check") this.#watchDetached(body.run_id);
    if (!found || this.#hasActiveWatch(Date.now())) {
      this.#queue.push(event);
      return;
    }

    if (found.kind === "running_check") {
      if (this.#unpushedTotal >= MAX_UNPUSHED_SESSION) {
        this.#queue.push(event);
        return;
      }
      this.#unpushedTotal++;
      const { command, description, wakeNote } = runningCheckMonitor(found);
      const armed = this.monitors.arm(
        { command, description, timeout_ms: MONITOR_MAX_MS, cwd: found.topLevel },
        { wakeNote },
      );
      if (armed.ok) {
        this.#queue.push(
          syntheticMonitorItem(
            armed.id,
            body.run_id,
            description,
            command,
            MONITOR_MAX_MS,
            "Auto-armed by fleetd for the running background pre-push check.",
          ),
        );
      }
      this.#queue.push(event);
      return;
    }

    if (askedLead) {
      this.#queue.push(event);
      return;
    }
    if (found.headSha === this.#lastUnpushedHead || this.#unpushedTotal >= MAX_UNPUSHED_SESSION) {
      this.#queue.push(event);
      return;
    }
    this.#unpushedTotal++;

    const seq = ++this.#monitorSeq;
    const watchId = `fleetd-unpushed-${this.#spawnId}-${seq}`;
    // Keep SessionService.#stopIdle from closing the process (especially Claude) before RunStarted arrives.
    this.#queue.push(
      syntheticMonitorItem(
        watchId,
        body.run_id,
        "unpushed commits",
        "git status",
        60_000,
        "Resuming writer to push local commits.",
      ),
    );
    this.#queue.push(event);
    this.#queue.push({ WatchEnded: { tool_use_id: watchId } });
    if (this.#taskMonitors) return this.wakeFromMonitor(PUSH_RECHECK);
    this.#lastUnpushedHead = found.headSha;
    const runId = `${this.sessionId}-unpushed-${this.#spawnId}-${seq}`;
    this.#take(this.mapper.send(runId, unpushedWakeMessage(found), "plain"));
  }

  #flushDelta(): void {
    if (this.#pendingDelta) this.#queue.push(this.#pendingDelta);
    this.#pendingDelta = undefined;
  }

  /** Hands over what is waiting; deltas already read but not merged go now too, as nothing else is waiting. */
  #deliver(): void {
    this.#flushDelta();
    const queue = this.#queue;
    this.#queue = [];
    if (this.#eventsOpen) for (const event of queue) this.onEvent(event);
  }

  async #exited(code: number | null, sig: NodeJS.Signals | null): Promise<void> {
    // Bun has collected the status; from here the pid is no longer claude's.
    untrack(this.pid);
    clearTimeout(this.#timer);
    clearTimeout(this.#quietTimer);
    // Whatever the session started dies with it, which also releases any pipe a descendant held.
    this.#swept = dedupe([...this.#swept, ...sweep(this.pid, this.marker)]).filter(this.#allowed);
    signal(this.#swept, "SIGKILL", this.#allowed);
    if (this.#ended < 2) {
      await Promise.race([
        new Promise<void>((resolve) => (this.#endedWaiter = () => this.#ended >= 2 && resolve())),
        Bun.sleep(DRAIN_MS),
      ]);
    }
    await reap(this.#swept, REAP_MS);
    const exit: ExitInfo = {
      code: sig === null ? code : null,
      signal: sig === null ? null : (constants.signals[sig] ?? null),
      stderr_tail: this.mapper.stderrTail(),
    };
    // `Exited` is told on its own: a turn that ends here says the agent is gone, so no new message goes to it in between.
    this.#push(this.mapper.exited(exit, systemNow()).map((e) => (typeof e === "object" && "RunEnded" in e ? { RunEnded: { ...e.RunEnded, exited: true } } : e)));
    this.#phase = "killed";
    // On its own, so the exit is not held up by it. A later spawn of the session has another marker.
    void resweep(this.marker, this.#allowed);
    this.#deliver();
  }
}

/** Sweeps the exited spawn marked `marker` again, for what the sweep at the exit missed: a process that was mid-`exec`
 * then had an empty environment, so no readable marker. By the marker alone: claude's pid may be another's now. */
async function resweep(marker: string, allowed: (p: Proc) => boolean): Promise<void> {
  for (let i = 0; i < RESWEEPS; i++) {
    await Bun.sleep(RESWEEP_AFTER_MS);
    const found = sweepMarked(marker).filter(allowed);
    if (!found.length) return;
    warn(`killing ${found.length} process(es) the sweep at claude's exit missed {"marker":"${marker}"}`);
    signal(found, "SIGKILL", allowed);
    await reap(found, REAP_MS);
  }
}
