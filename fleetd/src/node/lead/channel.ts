// A node.sock call answered: one `lead_call` line (or `browser_call`, `hold`, `agent_tools`) in, one result line back, from a process on
// this machine or a box's channel (`leadChannel`), sent on over whichever link to the hub is up (`LeadRelay`). A session
// its launch keeps to a few tools (a review's screen check) is offered and answered only those here (`keptOut`). Box side
// (docs/CONTRIBUTING.md "The package"): the socket itself and the kernel's word on who called are ./index.ts and
// ./peer.ts, so a service with no node answers a box's node.sock calls with it too.
import { Duplex } from "node:stream";
import type { Masker } from "../mask.ts";
import { isCallId, LEAD_CALL_ONCE } from "../../shared/lead_once.ts";
import { HUB_CAP_OWN_ONLY, HUB_CAP_TASK_PLACEMENT, HUB_CAP_TASK_SIZE, type NodeFrame } from "../../shared/node_link.ts";
import { headUtf16 } from "../text.ts";
import type { GitTools } from "../../shared/git_agent.ts";
import { BUILT_IN, forGitHost, SERVER_NAME, snapshotHash, withPersonalComputer, type Snapshot } from "../../cli/agent_mcp/tools.ts";

/** `host`: the call comes from the session's own registered host (its Monitors, its background commands' ends), not
 * from the agent or anything it started; on a box's channel, where the host is the box's own, the two aren't told apart.
 * `toolServer`: best-effort tag that the caller looks like the session's `fleetd agent-mcp` tool server (stops
 * accidents and plain shell scripts; not a same-OS-user security boundary). */
export type PeerSession =
  | { kind: "session"; session: string; host?: true; toolServer?: true }
  | { kind: "detached"; session: string }
  | { kind: "outside" };

/** Where a call to the node came in: a process on this machine, by the kernel's pid for it (undefined when the kernel
 * didn't say), or a box's channel (../sandbox/box.ts), which is its session's by the connection alone: nothing in a
 * box has a pid on this machine, and nothing it sends names another session. */
export type Caller = number | undefined | { box: string; toolServer?: true };

/** The session `caller` runs in: a box's is its own; a process's is what `byPid` finds from its pid. */
export function identify(caller: Caller, byPid: (pid: number) => PeerSession): PeerSession | undefined {
  if (typeof caller === "object") {
    return { kind: "session", session: caller.box, host: true, ...(caller.toolServer ? { toolServer: true } : {}) };
  }
  return caller === undefined ? undefined : byPid(caller);
}

export const HUB_UNREACHABLE = "fleetd workspace is restarting; try again shortly";
/** How long a call waits for the hub link to be up. */
const LINK_WAIT_MS = 5_000;
/** How long it waits instead when the link dropped within RECENT_DROP_MS: the hub is likely restarting for an update. */
const RELINK_WAIT_MS = 30_000;
const RECENT_DROP_MS = 60_000;
const ANSWER_TIMEOUT_MS = 30_000;
/** A box's `mac_where` and `mac_send`: past the hub's own wait for the Mac (hub/mac_tool SEND_WAIT, 170 s). */
const MAC_WAIT_MS = 180_000;
/** A `share_port`, which may start its server and wait for its port: past the hub's own wait for the machine
 * (hub/share_links/tools.ts START_WAIT_MS, 45 s). */
const SHARE_WAIT_MS = 60_000;
/** A `personal_computer` foreground command may run up to 60 s. */
const PC_WAIT_MS = 75_000;
const MAX_FRAME_BYTES = 256 * 1024;
export const MAX_BROWSER_FRAME_BYTES = 8 << 20;
export const MAX_JOB_FRAME_BYTES = 32 << 20;

/** Lead calls only the node makes, for a session's browser, the agents' Mac and its MCP relay (hub/tasks/policy.rs
 * NODE_OPS). */
export const NODE_OPS = [
  "browser_session", "browser_recording_part", "browser_takeover", "browser_signins_get", "browser_signins_put",
  "purchase_open", "purchase_claim", "purchase_filled",
  "secure_input_open", "secure_input_claim", "secure_input_filled", "sign_in_open", "vault_fill", "vault_filled", "session_route", "session_step", "mac_where",
  "mac_send", "mcp_oauth_renew", "google_tool", "github_token_renew",
];

/** The node's own calls a box's session sends itself: in a hosted box, the node's half of `fleetd mac` runs in the box,
 * where the worktree is (cli/mac_tool.ts). Each goes out as the box's session, sealed to the Mac, never masked. */
export const BOX_MAC_OPS = ["mac_where", "mac_send"];

export type McpToolError = { code: string; message: string; fix?: string };
/** `resent`: the caller sends it again after a cut before its answer (../../shared/lead_once.ts). */
export type LeadCallFrame = { id: string; cwd: string; call: { op: string } & Record<string, unknown>; threadId?: string; resent?: boolean };
export type LeadResultFrame = { id: string; result?: unknown; error?: McpToolError };

const errorFrame = (id: string, error: McpToolError): LeadResultFrame => ({ id, error });
const unanswered = (id: string, why: string) =>
  errorFrame(id, { code: "machine_offline", message: `${why}; the call may or may not have gone through`, fix: "try again shortly" });

/** The node's half of lead-side calls: frames in from the socket, out over whichever link is up. */
export class LeadRelay {
  #send: ((frame: NodeFrame) => void) | undefined;
  #pending = new Map<string, (frame: LeadResultFrame) => void>();
  #nextId = 0;
  #hubCaps: string[] = [];
  #linkedWaiters: (() => void)[] = [];
  /** When the hub link last dropped (performance.now()). */
  #dropped: number | undefined;
  #stopped = false;
  /** Holds the node's agents between steps (`fleetd update` ahead of the node's restart). */
  hold: (() => number) | undefined;
  /** The agents' Mac: no lead call leaves it. */
  toolOnly = false;

  /** A welcomed link routes calls through `send` until the returned function detaches it, failing what still waits. */
  attach(send: (frame: NodeFrame) => void, hubCaps: string[]): () => void {
    this.#send = send;
    this.#hubCaps = hubCaps;
    for (const w of this.#linkedWaiters.splice(0)) w();
    return () => {
      if (this.#send !== send) return;
      this.#send = undefined;
      this.#dropped = performance.now();
      const pending = [...this.#pending];
      this.#pending.clear();
      for (const [id, answer] of pending) answer(unanswered(id, "the link to the fleetd workspace dropped before it answered"));
    };
  }

  /** The node is stopping: its link doesn't come back, so no call waits for it, now or from here on. */
  stop(): void {
    this.#stopped = true;
    for (const w of this.#linkedWaiters.splice(0)) w();
  }

  hubCan(capability: string): boolean {
    return this.#hubCaps.includes(capability);
  }

  /** A `lead_result` frame from the hub. */
  resolve(frame: LeadResultFrame): void {
    const answer = this.#pending.get(frame.id);
    if (answer) {
      this.#pending.delete(frame.id);
      answer(frame);
    }
  }

  /** Forwards one frame and returns the hub's answer under the caller's id, which goes with it as `callId` when it is
   * one call's own. Never throws: trouble is an error frame. A call lost after sending may have run, so this never
   * sends it again; a caller that does (`resent`) is sent on only to a hub that answers a repeated `callId` once. */
  async call(frame: LeadCallFrame, waitMs = ANSWER_TIMEOUT_MS): Promise<LeadResultFrame> {
    const callerId = frame.id;
    if (!this.#send && !this.#stopped) {
      const restarting = this.#dropped !== undefined && performance.now() - this.#dropped < RECENT_DROP_MS;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, restarting ? RELINK_WAIT_MS : LINK_WAIT_MS);
        this.#linkedWaiters.push(() => (clearTimeout(timer), resolve()));
      });
    }
    const send = this.#send;
    if (!send) return errorFrame(callerId, { code: "machine_offline", message: HUB_UNREACHABLE });
    const callId = isCallId(callerId) ? callerId : undefined;
    if (frame.resent && !(callId && this.hubCan(LEAD_CALL_ONCE)))
      return unanswered(callerId, "the connection was cut before the answer came, and this workspace can't take the call again safely");
    if (frame.call.op === "task_spawn" && frame.call.placement != null && !this.hubCan(HUB_CAP_TASK_PLACEMENT)) {
      return errorFrame(callerId, { code: "invalid", message: `This hub is too old to honor ${frame.call.placement} placement. Update the hub first.` });
    }
    if (frame.call.op === "task_spawn" && (frame.call.size != null || frame.call.fresh === true) && !this.hubCan(HUB_CAP_TASK_SIZE)) {
      return errorFrame(callerId, { code: "invalid", message: "This hub is too old to honor computer size or fresh computer requests. Update the hub first." });
    }
    const id = `lc-${++this.#nextId}`;
    const answered = new Promise<LeadResultFrame>((resolve) => this.#pending.set(id, resolve));
    send({ t: "lead_call", ...frame, id, ...(callId ? { callId } : {}) });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<LeadResultFrame>((resolve) => {
      timer = setTimeout(() => resolve(unanswered(id, `the fleetd workspace did not answer within ${Math.round(waitMs / 1000)} s`)), waitMs);
    });
    const result = await Promise.race([answered, timeout]);
    clearTimeout(timer);
    this.#pending.delete(id);
    return { ...result, id: callerId };
  }
}

/** Names the session a call comes from by where its process runs, never by what the frame claims. */
export function attribute(frame: LeadCallFrame, peer: PeerSession | undefined): LeadCallFrame | LeadResultFrame {
  const refuse = (message: string, fix: string) => errorFrame(frame.id, { code: "forbidden", message, fix });
  const claimed = frame.threadId;
  if (!peer) return refuse("the node could not tell which process made this call", "run fleetd from a normal shell on this machine");
  switch (peer.kind) {
    case "detached":
      return refuse(
        `this call comes from a process session ${peer.session} left running in the background`,
        "make the call from the session itself, through its fleetd tools",
      );
    case "session":
      if (claimed !== undefined && claimed !== peer.session)
        return refuse(
          `this call names session ${claimed} but runs in session ${peer.session}`,
          "use your own fleetd tools; a session acts only as itself",
        );
      return { ...frame, threadId: peer.session };
    case "outside":
      if (claimed !== undefined)
        return refuse(`this call names fleetd session ${claimed} but does not run in it`, "unset FLEETD_THREAD_ID to act as yourself");
      return frame;
  }
}

const isResult = (v: LeadCallFrame | LeadResultFrame): v is LeadResultFrame => !("call" in v);

/** The calls a fleetd tool makes besides its own: job_run's key to seal a file to, a monitor's wake, and opt-in tools. */
const TOOL_OF_OP: Record<string, string> = {
  personal_computer: "personal_computer",
  job_key: "job_run",
  monitor_wake: "monitor",
};
/** Whether `only`, a session's kept list as its launch gave it (`mcp__fleetd__report`; `mcp__fleetd` is every tool),
 * has the fleetd tool `name`. */
const listed = (only: readonly string[], name: string) => only.includes(`mcp__${SERVER_NAME}`) || only.includes(`mcp__${SERVER_NAME}__${name}`);

/** Why a session kept to `only` can't make the call `op`: it is a fleetd tool's call, a lead's or an agent's, and no
 * tool on the list makes it. undefined for a session kept to nothing, and for a call no tool makes (a connection's
 * relay, a phone's step), which is nobody's to list. Read from the session's record, so a settings file in its folder
 * that lets the harness call a tool without asking gets it no further than this. */
export function keptOut(only: readonly string[] | undefined, op: string): McpToolError | undefined {
  if (!only) return;
  if (op === "pull_request" && listed(only, "pull_request")) return;
  const alias = TOOL_OF_OP[op];
  const tools = alias ? [alias] : BUILT_IN.tools.filter((t) => t.op === op).map((t) => t.name);
  if (tools.length === 0 || tools.some((name) => listed(only, name))) return;
  return {
    code: "forbidden",
    message: `fleetd policy: ${tools[0]} is not one of the tools this session may use`,
    fix: "do without it, with the tools you were given, and say so in your result",
  };
}

function ownMachines(snapshot: Snapshot): Snapshot {
  const tools = snapshot.tools.filter((t) => !t.name.startsWith("job_")).map((t) => {
    if (t.name !== "spawn_agent") return t;
    const { computer, size, fresh, ...properties } = t.inputSchema.properties as Record<string, unknown>;
    properties.placement = { type: "string", enum: ["own"] };
    return { ...t, description: t.description.replace(" hosted: fleetd only.", ""), inputSchema: { ...t.inputSchema, properties } };
  });
  return { ...snapshot, tools };
}

const hashes = new Map<string, { hash: string; snapshot: Snapshot }>();
/** `agent_tools`: the tools this build's agent-mcp serves, for a running one started from an older build to serve
 * instead (cli/agent_mcp/index.ts `serve`); only their hash when `have` is it already. A session kept to `only` is
 * given the ones on its list and no other, so its server neither lists nor runs the rest. */
export function agentTools(
  have: unknown,
  only?: readonly string[],
  git?: GitTools,
  personalComputer = false,
  ownOnly = false,
): Record<string, unknown> {
  const key = JSON.stringify([only, git, personalComputer, ownOnly]);
  let served = hashes.get(key);
  if (!served) {
    const base = git ? forGitHost(git, personalComputer) : withPersonalComputer(BUILT_IN, personalComputer);
    const all = ownOnly ? ownMachines(base) : base;
    const snapshot = only ? { ...all, tools: all.tools.filter((t) => listed(only, t.name)) } : all;
    // A handful of lists at most: the unkept one, a screen check's, a memory refresh's.
    if (hashes.size >= 32) hashes.clear();
    hashes.set(key, (served = { hash: snapshotHash(snapshot), snapshot }));
  }
  return have === served.hash ? { t: "agent_tools", hash: served.hash } : { t: "agent_tools", hash: served.hash, snapshot: served.snapshot };
}

export type LeadSocketHooks = {
  relay: LeadRelay;
  /** Which session a calling process runs in. */
  identify: (pid: number) => PeerSession;
  /** The masker for a session's calls; throws why there is none. */
  maskFor: (session: string) => Masker;
  gitTools?: (session: string) => GitTools | undefined;
  /** Whether anyone in the workspace has a personal computer, switched on or off again (gates the `personal_computer` tool). */
  personalComputer?: (session: string | undefined) => boolean | Promise<boolean>;
  /** The tools a session's launch keeps it to, from its own record (`SessionLaunch.allowedOnly` and `allowedTools`):
   * undefined for a session kept to nothing. Without it no session here is kept. A service whose record is a query
   * away answers with a promise. */
  only?: (session: string) => readonly string[] | undefined | Promise<readonly string[] | undefined>;
  /** A service may take a box's watch before any command runs. Undefined leaves it to the session host. */
  monitor?: (session: string, request: { command: string; timeoutMs?: number; description?: string }) => Promise<string | undefined>;
  /** Answers a `browser_call` (node/browser's); without it, browser calls are refused. */
  browser?: (session: string, frame: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** Answers a session's `fleetd mac` step (node/mac_tool's, through node.area("local")): `{ result }` or `{ error }`.
   * Without it, `mac` is refused. */
  mac?: (session: string, frame: Record<string, unknown>) => Promise<Record<string, unknown>>;
};

/** Answers one line from the socket, or from a box's channel (`caller` a box: leadChannel). */
export async function answerLine(line: string, caller: Caller, hooks: LeadSocketHooks): Promise<Record<string, unknown>> {
  const bad = (message: string) => ({ t: "lead_result", ...errorFrame("invalid", { code: "invalid", message: headUtf16(message, 500) }) });
  let frame: Record<string, unknown>;
  try {
    frame = JSON.parse(line) as Record<string, unknown>;
  } catch (error) {
    return bad(`not a lead_call frame: ${(error as Error).message}`);
  }
  const peer = () => identify(caller, hooks.identify);
  /** What the session a call comes from is kept to. */
  const kept = async (session: string | undefined) => (session === undefined ? undefined : hooks.only?.(session));
  if (frame.t === "agent_tools") {
    // A process a kept session left running is shown no more than the session is.
    const who = hooks.only || hooks.gitTools || hooks.personalComputer ? peer() : undefined;
    const session = who && who.kind !== "outside" ? who.session : undefined;
    const pc = hooks.personalComputer ? await hooks.personalComputer(session) : false;
    const tools = agentTools(frame.have, await kept(session), session ? hooks.gitTools?.(session) : undefined, pc, hooks.relay?.hubCan(HUB_CAP_OWN_ONLY));
    return typeof caller === "object" && hooks.monitor ? { ...tools, serviceMonitor: true } : tools;
  }
  if (frame.t === "hold") {
    const who = peer();
    if (who?.kind !== "outside") return bad("only a person's shell holds the node's agents, never a session");
    if (!hooks.relay.hold) return bad("this node doesn't hold its agents");
    return { t: "held", steps: hooks.relay.hold() };
  }
  if (frame.t === "browser_call") {
    const refuse = (message: string, fix: string) => ({ t: "browser_result", id: frame.id, error: { code: "forbidden", message, fix } });
    if (!hooks.browser)
      return { t: "browser_result", id: frame.id, error: { code: "invalid", message: "this machine runs no browser sessions", fix: "do without a browser and say so in your result" } };
    const who = peer();
    if (who?.kind === "session" && (frame.threadId === undefined || frame.threadId === who.session)) {
      const out = keptOut(await kept(who.session), String((frame.call as { op?: unknown } | undefined)?.op));
      if (out) return { t: "browser_result", id: frame.id, error: out };
      return { t: "browser_result", ...(await hooks.browser(who.session, frame)) };
    }
    return refuse("a browser session belongs to an agent's session, and this call comes from none", "use the browser tools of a fleetd agent");
  }
  if (frame.t !== "lead_call") return bad('not a lead_call frame: expected t: "lead_call", "browser_call", "hold" or "agent_tools"');
  const call = frame as unknown as LeadCallFrame;
  if (typeof call.id !== "string" || typeof call.call?.op !== "string") return bad("not a lead_call frame: it has no id or call");
  const op = call.call.op;
  const boxMac = typeof caller === "object" && BOX_MAC_OPS.includes(op);
  // A push's piece is up to 2 MB, sealed; personal_computer write_file takes up to 1 MiB.
  const limit = op === "job_run" ? MAX_JOB_FRAME_BYTES : op === "artifact_publish" || op === "personal_computer" || boxMac ? MAX_BROWSER_FRAME_BYTES : MAX_FRAME_BYTES;
  if (line.length > limit) return bad(`frame is larger than ${limit} bytes (${line.length} for lead_call ${call.id})`);
  const reply = (r: LeadResultFrame) => ({ t: "lead_result", ...r });
  if (hooks.relay.toolOnly)
    return reply(
      errorFrame(call.id, {
        code: "forbidden",
        message: "this Mac is a tool for agents elsewhere: run fleetd from your own machine",
        fix: "agents reach this Mac with `mac run` and `mac sim` from their own machine; a person runs fleetd commands on theirs",
      }),
    );
  // `fleetd mac` is the node's to answer, for the session its process runs in: never masked or sent on as it is.
  if (op === "mac") {
    if (!hooks.mac) return reply(errorFrame(call.id, { code: "invalid", message: "this node doesn't reach the agents' Mac" }));
    // Nothing here answers a repeat once: a step sent again would run again.
    if (call.resent) return reply(unanswered(call.id, "the connection was cut before the answer came"));
    const attributed = attribute(call, peer());
    if (isResult(attributed)) return reply(attributed);
    if (attributed.threadId === undefined)
      return reply(
        errorFrame(call.id, {
          code: "forbidden",
          message: "the agents' Mac is for agents' sessions, and this call comes from none",
          fix: "run fleetd mac from an agent's session",
        }),
      );
    const answered = await hooks.mac(attributed.threadId, attributed as unknown as Record<string, unknown>);
    return reply(
      answered.error !== undefined
        ? errorFrame(call.id, answered.error as McpToolError)
        : { id: call.id, result: answered.result },
    );
  }
  if (NODE_OPS.includes(op) && !boxMac)
    return reply(
      errorFrame(call.id, {
        code: "forbidden",
        message: `${op} is the node's own call for a browser session`,
        fix: "use session_start and session_end; the node reports the session itself",
      }),
    );
  const who = peer();
  const attributed = attribute(call, who);
  if (isResult(attributed)) return reply(attributed);
  // Best-effort check: require the caller to look like the session's `fleetd agent-mcp` tool server rather than a plain
  // shell command or background script. Not a same-OS-user security boundary (everything in the session runs as one user).
  if (op === "personal_computer" && !(who?.kind === "session" && who.toolServer === true)) {
    return reply(
      errorFrame(call.id, {
        code: "forbidden",
        message: "personal_computer may only be called by the session's own tool server",
        fix: "use the session's personal_computer tool instead of calling node.sock from a command or background process",
      }),
    );
  }
  if (attributed.threadId === undefined) return reply(await hooks.relay.call(attributed));
  // A session's host wakes it when a command it left in the background ends, whatever the session is kept to: that is
  // the host's own call, not the `monitor` tool's. From the agent or a process it started, it is the tool's as before.
  const hostWake = op === "monitor_wake" && who?.kind === "session" && who.host === true;
  const only = hostWake ? undefined : await kept(attributed.threadId);
  const out = keptOut(only, op);
  if (out) return reply(errorFrame(call.id, out));
  // The step names the box's session, as the Mac checks its envelope against: never another's.
  if (boxMac) return reply(await hooks.relay.call(op === "mac_send" ? { ...attributed, call: { ...attributed.call, threadId: attributed.threadId } } : attributed, MAC_WAIT_MS));
  // No masker, no call: a session's call goes out masked or not at all.
  let masker: Masker;
  try {
    masker = hooks.maskFor(attributed.threadId);
  } catch (error) {
    return reply(
      errorFrame(call.id, {
        code: "failed",
        message: `the node could not read the session's secrets to mask this call (${(error as Error).message}), so it was not sent`,
        fix: "try again; if it keeps failing, check the node's log and restart it",
      }),
    );
  }
  if (op === "monitor" && typeof caller === "object" && hooks.monitor) {
    // This call ends here, outside the hub's replay cache. A lost answer must never arm a second watch.
    if (call.resent) return reply(unanswered(call.id, "the connection was cut before the answer came"));
    const { command, description, timeout_ms } = masker.value(attributed.call);
    const watch = typeof command === "string" && command === attributed.call.command && !keptOut(only, "wait_ci")
      ? await hooks.monitor(attributed.threadId, {
          command,
          ...(typeof description === "string" ? { description } : {}),
          ...(typeof timeout_ms === "number" ? { timeoutMs: timeout_ms } : {}),
        })
      : undefined;
    return reply({ id: call.id, result: watch === undefined ? { op, local: true } : { op, watch } });
  }
  const callWaitMs = op === "share_port" ? SHARE_WAIT_MS : op === "personal_computer" ? PC_WAIT_MS : undefined;
  const res = await hooks.relay.call({ ...attributed, call: masker.value(attributed.call) }, callWaitMs);
  if (op === "personal_computer" && attributed.call.action !== "fetch_file" && res.result !== undefined) {
    return reply({ ...res, result: masker.value(res.result) });
  }
  return reply(res);
}

/** One connection to a box's node.sock forward (../sandbox/box.ts), as one to the socket: a line in, one line out,
 * then the end. Its session is `box`'s, whatever the line claims. */
export function leadChannel(box: string, hooks: LeadSocketHooks, toolServer?: true): Duplex {
  let buf = "";
  let done = false;
  const decoder = new TextDecoder();
  const answer = (frame: unknown) => {
    channel.push(`${JSON.stringify(frame)}\n`);
    channel.push(null);
  };
  const respond = (line: string) => {
    done = true;
    answerLine(line, { box, ...(toolServer ? { toolServer: true } : {}) }, hooks).then(answer, () => channel.push(null));
  };
  const channel = new Duplex({
    read() {},
    write(chunk: Uint8Array, _encoding, callback) {
      if (!done) {
        buf += decoder.decode(chunk, { stream: true });
        const nl = buf.indexOf("\n");
        if (nl >= 0) respond(buf.slice(0, nl));
        else if (buf.length > MAX_JOB_FRAME_BYTES) {
          done = true;
          answer({ t: "lead_result", id: "invalid", error: { code: "invalid", message: `frame is larger than ${MAX_JOB_FRAME_BYTES} bytes` } });
        }
      }
      callback();
    },
    // Half-open: a caller that ends its side after writing still gets the answer.
    final(callback) {
      buf += decoder.decode();
      if (!done && buf.trim()) respond(buf);
      else if (!done) {
        done = true;
        channel.push(null);
      }
      callback();
    },
  });
  return channel;
}

