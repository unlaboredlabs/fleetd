// A stand-in node with sessions, for the tests of what the service asks a machine: it links as fleetd's own
// fake node does, answers each session call as the test tells it to, and keeps what it was asked.
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { POLICY_FILE_PATH } from "fleetd/hub/policy/file";
import type { MachineEvent, SessionCall, SessionError, SessionOutput, SessionSummary, ThreadEvent } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import type { TestDb } from "../harness.ts";
import { type TestTeam, until } from "../link/fixtures.ts";

export const AT = "2031-05-06T07:08:09.000Z";
export const LATER = "2031-05-06T07:09:00.000Z";

export type Answer = SessionOutput | { err: SessionError } | undefined;

/** A stand-in node with sessions: what it answers each session call with, and what it was asked. */
export type Machine = {
  node: FakeNode;
  /** Every session call but the runner's check and a read of the policy file its `answer` left to the stand-in, in order. */
  calls: SessionCall[];
  /** One event of the machine's stream, said `at` when it matters. */
  say(seq: number, event: MachineEvent, at?: string): void;
  /** One event of a followed session. */
  tell(sessionId: string, event: ThreadEvent): void;
  /** Answers a call its `answer` left unanswered. */
  reply(call: SessionCall, said: Exclude<Answer, undefined>): void;
};

/** What a node's command ends with (`cmd_result`), as `git` says it. */
export type Ran = { exitCode: number; outputTail: string };
/** A checkout with no `origin`: what `git remote get-url origin` says there. */
export const NO_ORIGIN: Ran = { exitCode: 2, outputTail: "error: No such remote 'origin'\n" };

/**
 * Links a machine of the team to the n-th instance, with `enrollToken` when given (else a join code of its own). `answer` gives each session call's reply (undefined leaves it
 * unanswered); a subscription it doesn't answer is accepted with nothing to say, and a read of the project's policy
 * file it doesn't answer finds none, as in a checkout without one. A command (`cmd_check`) ends as `options.run` says
 * (undefined leaves it to the test's own listener), else as git does in a checkout with no `origin`.
 */
export async function online(
  t: TestTeam,
  n: number,
  answer: (call: SessionCall, m: Machine) => Answer | Promise<Answer> = () => undefined,
  options: { key?: FakeNode["key"]; enrollToken?: string; machineId?: string; capabilities?: string[]; run?: (cwd: string, argv: string[]) => Ran | undefined } = {},
): Promise<Machine> {
  const machineId = options.machineId ?? "devbox";
  const node = new FakeNode(t.at(n).link, { machineId, capabilities: options.capabilities ?? [], cmdCheck: false, ...(options.key ? { key: options.key } : { enrollToken: options.enrollToken ?? (await t.code(machineId)) }) });
  const ids = new Map<SessionCall, unknown>();
  /** The sessions it said or launched, as it last said each. */
  const known = new Map<string, SessionSummary>();
  const m: Machine = {
    node,
    calls: [],
    say: (seq, event, at = AT) => {
      if (event.type === "session_updated") known.set(event.sessionId, event);
      if (event.type === "snapshot") for (const one of event.sessions) known.set(one.sessionId, one);
      node.send({ t: "machine_event", seq, at, event });
    },
    tell: (sessionId, event) => node.send({ t: "thread_event", sessionId, at: AT, event }),
    reply: (call, said) => node.send({ t: "session_reply", id: ids.get(call), result: "err" in said ? said : { ok: said } }),
  };
  node.ws.addEventListener("message", (e) => {
    const frame = JSON.parse(e.data as string) as Frame;
    if (frame.t === "cmd_check") {
      const ran = options.run ? options.run(frame.cwd as string, frame.argv as string[]) : NO_ORIGIN;
      if (ran) node.send({ t: "cmd_result", id: frame.id, ...ran, timedOut: false });
      return;
    }
    if (frame.t !== "session_call") return;
    const call = frame.call as SessionCall;
    if (call.op === "runner_info") return;
    m.calls.push(call);
    ids.set(call, frame.id);
    const send = (given: Answer) => {
      let said = given ?? (call.op === "subscribe" ? ({ kind: "done" } as const) : undefined);
      // A session it said or launched is one it has, as a node does: a follow its `answer` leaves gets it as last said,
      // with no messages or items (an ended agent's read of its steps, src/tasks/kept.ts, finds it at once).
      if (!said && call.op === "follow") said = followed(known, m.calls, call.sessionId);
      // And what it changed there: nothing the stand-in knows of (an ended writer's files, src/tasks/kept.ts).
      if (!said && call.op === "changes" && followed(known, m.calls, call.sessionId)) said = { kind: "changes", paths: [] };
      if (!said && call.op === "read_file" && call.path === POLICY_FILE_PATH) {
        m.calls.splice(m.calls.indexOf(call), 1);
        said = { kind: "file" };
      }
      if (said) node.send({ t: "session_reply", id: frame.id, result: "err" in said ? said : { ok: said } });
    };
    const given = answer(call, m);
    if (given instanceof Promise) void given.then(send);
    else send(given);
  });
  await until(async () => (await t.machine(machineId))?.status === "online", `${machineId} online`);
  return m;
}

/** A follow's snapshot of a session the stand-in said or was asked to launch; undefined for any other. */
function followed(known: Map<string, SessionSummary>, calls: SessionCall[], sessionId: string): Answer {
  const launch = calls.find((c) => c.op === "launch" && c.sessionId === sessionId);
  const summary = known.get(sessionId) ?? (launch?.op === "launch" ? running(sessionId, launch.runId) : undefined);
  return summary && { kind: "snapshot", summary, messages: [], items: [], runs: [], truncated: false };
}

export const session = (sessionId: string, more: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId,
  projectId: "p1",
  title: `Task ${sessionId}`,
  status: "idle",
  model: "claude-fable-5",
  effort: "high",
  runtimeMode: "full-access",
  createdAt: AT,
  updatedAt: AT,
  ...more,
});

export const running = (sessionId: string, runId: string): SessionSummary =>
  session(sessionId, { status: "running", activeRunId: runId, latestRun: { id: runId, status: "running", ordinal: 1, startedAt: AT }, updatedAt: AT });

export const completed = (sessionId: string, runId: string): SessionSummary =>
  session(sessionId, { latestRun: { id: runId, status: "completed", ordinal: 1, startedAt: AT, endedAt: LATER, end: "completed" }, latestAssistantTail: "All done.", updatedAt: LATER });

export const project = { projectId: "p1", title: "Shop", workspaceRoot: "/home/dev/shop", updatedAt: AT };

/** The node's first words on a subscription: everything current, then that it has said it all. */
export const snapshot =
  (seq: number, sessions: SessionSummary[], projects = [project]) =>
  (call: SessionCall, m: Machine): Answer => {
    if (call.op !== "subscribe") return undefined;
    m.say(seq, { type: "snapshot", projects, sessions });
    m.say(seq, { type: "caught_up" });
    return { kind: "done" };
  };

/**
 * What a call fails with. Not `expect(...).rejects`: that matcher runs the event loop from inside whatever woke the
 * test, and when that was a frame on a machine's link, the link's socket is dropped at its next frame.
 */
export const failure = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => undefined,
    (error: unknown) => error,
  );

/** Runs due task jobs on `via` and waits for every retry and stop they started. */
export async function settleTasks(via: Instance, opts: { db?: TestDb; tail?: boolean } = {}): Promise<void> {
  await via.jobs();
  await via.jobs();
  if (opts.db) {
    for (let i = 0; i < 6 && (await opts.db.admin`select 1 from jobs where kind in ('tasks.keep', 'tasks.stop') and due_at <= now() limit 1`).length > 0; i++) {
      await via.jobs();
    }
  }
  await retriesSettled(via.service);
  await stopsSettled(via.service);
  if (opts.tail ?? !opts.db) {
    await via.jobs();
    await retriesSettled(via.service);
  }
}

/** A stand-in machine answerer that launches and optionally sends/stops/releases sessions, announcing each update. */
export function launchAgent(opts: {
  send?: boolean;
  release?: boolean;
  sessions?: SessionSummary[];
  onCall?: (call: SessionCall, m: Machine, say: (m: Machine, s: SessionSummary) => void) => Answer | "default";
} = {}) {
  let seq = 1;
  const say = (m: Machine, summary: SessionSummary) => m.say(++seq, { type: "session_updated", ...summary });
  const answer = (call: SessionCall, m: Machine): Answer => {
    if (opts.onCall) {
      const r = opts.onCall(call, m, say);
      if (r !== "default") return r;
    }
    if (call.op === "subscribe") return snapshot(1, opts.sessions ?? [])(call, m);
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "stop" || (opts.release && call.op === "release")) return { kind: "done" };
    if (opts.send && call.op === "send") {
      say(m, running(call.sessionId, call.runId));
      return { kind: "sent", runId: call.runId, queued: false };
    }
    if (call.op !== "launch") return undefined;
    say(m, running(call.sessionId, call.runId));
    return { kind: "launched", summary: running(call.sessionId, call.runId) };
  };
  return { answer, say };
}
