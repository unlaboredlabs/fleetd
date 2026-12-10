// Session rows to events, over one machine's day in the node's machine-stream shape:
// three sessions on one project, a completed turn (a), an
// approval then an interrupt (c) and a failure (d), first live, then resumed by replay and by snapshot.
import { expect, test } from "bun:test";
import {
  applyMachineEvent,
  knownRun,
  newShellState,
  phase,
  type ShellState,
  type StoredThread,
  transitionEvent,
} from "../src/hub/executor/shell_mapper.ts";
import { MAX_DATA_BYTES, trim } from "../src/hub/store/new_event.ts";
import type { MachineEvent, SessionSummary } from "../src/shared/sessions.ts";

const MACHINE = "lab-b";
const NOW = "2026-10-17T11:00:00.000Z";
const T0 = "2026-10-17T10:00:00.000Z";
const BEFORE = 10;
const AFTER = 17;

const at = (minute: number) => `2026-10-17T10:${String(minute).padStart(2, "0")}:00.000Z`;
const run = (id: string, status: string, ordinal: number, extra: Record<string, unknown> = {}) => ({ id, status, ordinal, ...extra });

function row(name: string, minute: number, latestRun: unknown, extra: Record<string, unknown> = {}): SessionSummary {
  return {
    sessionId: `s-${name}`,
    projectId: "p1",
    title: `fixtures: ${name}`,
    status: "idle",
    model: "claude-haiku-5-5",
    effort: "low",
    runtimeMode: "full-access",
    createdAt: T0,
    updatedAt: at(minute),
    ...(latestRun ? { latestRun } : {}),
    ...extra,
  } as SessionSummary;
}

const running = (name: string, minute: number, runId: string, ordinal: number) =>
  row(name, minute, run(runId, "running", ordinal), { status: "running", activeRunId: runId });
const aDoneBefore = () => row("a", 1, run("a1", "completed", 1), { latestAssistantTail: "OK\nsecond line" });
const aDone = () => row("a", 3, run("a2", "completed", 2), { latestAssistantTail: "TWO" });
const cWaiting = (request: string) =>
  row("c", 5, run("c1", "waiting", 1), {
    status: "waiting",
    activeRunId: "c1",
    pendingPermission: { requestId: request, toolName: "Bash", summary: "rm -rf build" },
  });
const cInterrupted = () => row("c", 6, run("c1", "interrupted", 1), { status: "interrupted" });
const dFailed = (failure: unknown) => row("d", 8, run("d1", "failed", 1, { failure }), { status: "failed" });
const plainFailure = () => ({ class: "other", message: "Claude gave up after repeated API errors." });
const project = () => ({ projectId: "p1", title: "fixtures", workspaceRoot: "/work/project", updatedAt: T0 });
const snapshot = (sessions: SessionSummary[]): MachineEvent => ({ type: "snapshot", projects: [project()], sessions });
const updated = (s: SessionSummary): MachineEvent => ({ type: "session_updated", ...s });

const baseline = (): [number, MachineEvent] => [BEFORE, snapshot([aDoneBefore(), row("c", 0, undefined), row("d", 0, undefined)])];
const live = (): [number, MachineEvent][] =>
  [running("a", 2, "a2", 2), aDone(), running("c", 4, "c1", 1), cWaiting("q1"), cInterrupted(), running("d", 7, "d1", 1), dFailed(plainFailure())].map(
    (s, i) => [BEFORE + 1 + i, updated(s)],
  );
const finals = () => [aDone(), cInterrupted(), dFailed(plainFailure())];

function feed(events: [number, MachineEvent][], state: ShellState, stored = new Map<string, StoredThread>(), isBaseline = false): [string, string][] {
  const out: [string, string][] = [];
  for (const [seq, event] of events) {
    for (const t of applyMachineEvent(state, seq, event, { machineId: MACHINE, now: NOW, stored, baseline: isBaseline }).transitions) {
      out.push([`thread.${t.kind}`, t.threadId.replace(/^s-/, "")]);
    }
  }
  return out;
}

function beforeTurns(): ShellState {
  const state = newShellState();
  feed([baseline()], state, new Map(), true);
  return state;
}

test("live transitions once, in order", () => {
  expect(feed(live(), beforeTurns())).toEqual([
    ["thread.started", "a"],
    ["thread.completed", "a"],
    ["thread.started", "c"],
    ["thread.waiting", "c"],
    ["thread.interrupted", "c"],
    ["thread.started", "d"],
    ["thread.failed", "d"],
  ]);
});

test("rows delivered again emit nothing", () => {
  const once = feed(live(), beforeTurns());
  const twice = live().flatMap((e) => [e, e]);
  expect(feed(twice, beforeTurns())).toEqual(once);
});

function storedFrom(state: ShellState, withRuns: boolean): Map<string, StoredThread> {
  return new Map(
    [...state.threads].map(([id, t]) => {
      const run = knownRun(t);
      return [id, { summary: t.summary, ...(withRuns && run ? { lastRunId: run } : {}), ...(withRuns ? { lastRunStatus: phase(t.summary) } : {}) }];
    }),
  );
}

test("a restart reports runs that ended meanwhile, late, by run id", () => {
  const stored = storedFrom(beforeTurns(), true);
  const state = newShellState();
  const applied = applyMachineEvent(state, AFTER, snapshot(finals()), { machineId: MACHINE, now: NOW, stored, baseline: false });
  expect(applied.transitions.map((t) => [t.kind, t.threadId, t.late]).sort()).toEqual([
    // Run 2 of `a`: same phase, new run id.
    ["completed", "s-a", true],
    ["failed", "s-d", true],
    ["interrupted", "s-c", true],
  ]);
  const completed = applied.transitions.find((t) => t.threadId === "s-a")!;
  const data = transitionEvent(completed, state.threads.get("s-a")!, MACHINE).data as Record<string, unknown>;
  expect([data.status, data.late, data.runId]).toEqual(["completed", true, "a2"]);
  // A failure names the session's model, so its words name who couldn't be reached; a completion doesn't.
  expect(data.model).toBeUndefined();
  const died = transitionEvent(applied.transitions.find((t) => t.threadId === "s-d")!, state.threads.get("s-d")!, MACHINE).data as Record<string, unknown>;
  expect(died.model).toBe("claude-haiku-5-5");
  // Every changed row is written back with its run, so the next restart diffs against it.
  const last = applied.threads.findLast((t) => t.summary.threadId === "s-a");
  expect([last?.lastRunId, last?.lastRunStatus]).toEqual(["a2", "completed"]);
  expect([...(applied.present ?? [])].sort()).toEqual(["s-a", "s-c", "s-d"]);
});

test("a waiting permission with a long or escaping-heavy summary stays within MAX_DATA_BYTES so trim keeps data.permission intact", () => {
  const state = beforeTurns();
  const longSql = `node -e '\n${'SELECT "a", "b"\n'.repeat(130)}'`.slice(0, 2000);
  const waitingLong = row("c", 5, run("c1", "waiting", 1), {
    status: "waiting",
    activeRunId: "c1",
    pendingPermission: { requestId: "acp-8", toolName: "Bash", summary: longSql },
  });
  const applied = applyMachineEvent(state, BEFORE + 1, updated(waitingLong), { machineId: MACHINE, now: NOW, stored: new Map(), baseline: false });
  const tr = applied.transitions.find((t) => t.kind === "waiting")!;
  expect(tr).toBeDefined();
  const ev = transitionEvent(tr, state.threads.get("s-c")!, MACHINE);
  expect(Buffer.byteLength(JSON.stringify(ev.data))).toBeLessThanOrEqual(MAX_DATA_BYTES);
  const trimmed = trim(ev);
  expect(trimmed.data).toMatchObject({
    status: "waiting",
    runId: "c1",
    permission: { requestId: "acp-8", toolName: "Bash" },
  });
  expect((trimmed.data as { truncated?: boolean }).truncated).toBeUndefined();

  // Also fits with multi-byte characters and a large prior lastError attached to the summary.
  const emoji = "🔥".repeat(600);
  const waitingEmoji = row("d", 9, run("d2", "waiting", 2, { failure: { class: "other", message: '"err"\n'.repeat(120) } }), {
    status: "waiting",
    activeRunId: "d2",
    pendingPermission: { requestId: "acp-9", toolName: "Bash", summary: emoji },
  });
  const applied2 = applyMachineEvent(state, BEFORE + 2, updated(waitingEmoji), { machineId: MACHINE, now: NOW, stored: new Map(), baseline: false });
  const ev2 = transitionEvent(applied2.transitions.find((t) => t.kind === "waiting")!, state.threads.get("s-d")!, MACHINE);
  expect(Buffer.byteLength(JSON.stringify(ev2.data))).toBeLessThanOrEqual(MAX_DATA_BYTES);
  const trimmed2 = trim(ev2);
  expect(trimmed2.data).toMatchObject({
    status: "waiting",
    permission: { requestId: "acp-9", toolName: "Bash" },
  });
});

