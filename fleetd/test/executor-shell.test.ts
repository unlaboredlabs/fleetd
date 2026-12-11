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

test("a queued run behind an active run and its withdrawal on interrupt emit no spurious thread.started", () => {
  const state = beforeTurns();
  const events: [string, string | undefined, string | undefined][] = [];
  const push = (seq: number, s: SessionSummary) => {
    const applied = applyMachineEvent(state, seq, updated(s), { machineId: MACHINE, now: NOW, stored: new Map(), baseline: false });
    for (const tr of applied.transitions) {
      const ev = transitionEvent(tr, state.threads.get(tr.threadId)!, MACHINE);
      const data = ev.data as Record<string, unknown>;
      events.push([ev.type, data.runId as string | undefined, data.endCause as string | undefined]);
    }
  };
  // Active run r1 starts, then steer r2 is queued behind it.
  push(BEFORE + 1, running("c", 1, "r1", 1));
  push(BEFORE + 2, row("c", 2, run("r2", "queued", 2), { status: "running", activeRunId: "r1" }));
  // Watchdog interrupts: queued r2 ends withdrawn first, so settle() reverts latestRun back to r1 while r1 is still running.
  push(BEFORE + 3, running("c", 3, "r1", 1));
  // Active run r1 then ends interrupted by the watchdog.
  push(
    BEFORE + 4,
    row("c", 4, run("r1", "interrupted", 1, { end: "requested", endedBy: "watchdog", failure: { class: "process_exited", message: "watchdog", retries: 0 } }), {
      status: "interrupted",
    }),
  );
  expect(events).toEqual([
    ["thread.started", "r1", undefined],
    ["thread.interrupted", "r1", "requested"],
  ]);

  // When a queued steer r4 genuinely takes over from r3, thread.started fires once r4 becomes active.
  events.length = 0;
  push(BEFORE + 5, running("c", 5, "r3", 3));
  push(BEFORE + 6, row("c", 6, run("r4", "queued", 4), { status: "running", activeRunId: "r3" }));
  push(BEFORE + 7, running("c", 7, "r4", 4));
  push(BEFORE + 8, row("c", 8, run("r4", "completed", 4, { end: "completed" }), { status: "idle" }));
  expect(events).toEqual([
    ["thread.started", "r3", undefined],
    ["thread.started", "r4", undefined],
    ["thread.completed", "r4", "completed"],
  ]);

  // Queueing behind a starting run preserves activeRunStarting until the active run itself leaves starting.
  push(BEFORE + 9, row("d", 9, run("d1", "starting", 1), { status: "running", activeRunId: "d1" }));
  expect(state.threads.get("s-d")?.activeRunStarting).toBe(true);
  push(BEFORE + 10, row("d", 10, run("d2", "queued", 2), { status: "running", activeRunId: "d1" }));
  expect(state.threads.get("s-d")?.activeRunStarting).toBe(true);

  // Reverse interrupt order (Claude/agy boundary steer): active r5 ends interrupted BEFORE queued r6 ends,
  // transiently leaving activeRunId="r6" with status="queued". Must emit no spurious thread.started for r6.
  events.length = 0;
  push(BEFORE + 11, running("c", 11, "r5", 5));
  push(BEFORE + 12, row("c", 12, run("r6", "queued", 6), { status: "running", activeRunId: "r5" }));
  push(BEFORE + 13, row("c", 13, run("r6", "queued", 6), { status: "running", activeRunId: "r6" }));
  push(
    BEFORE + 14,
    row("c", 14, run("r5", "interrupted", 5, { end: "requested", endedBy: "watchdog", failure: { class: "process_exited", message: "watchdog", retries: 0 } }), {
      status: "interrupted",
    }),
  );
  expect(events).toEqual([
    ["thread.started", "r5", undefined],
    ["thread.interrupted", "r5", "requested"],
  ]);

  // Normal takeover via transient queued-only frame: thread.started fires once r8 actually enters running.
  events.length = 0;
  push(BEFORE + 15, running("c", 15, "r7", 7));
  push(BEFORE + 16, row("c", 16, run("r8", "queued", 8), { status: "running", activeRunId: "r7" }));
  push(BEFORE + 17, row("c", 17, run("r8", "queued", 8), { status: "running", activeRunId: "r8" }));
  push(BEFORE + 18, running("c", 18, "r8", 8));
  push(BEFORE + 19, row("c", 19, run("r8", "completed", 8, { end: "completed" }), { status: "idle" }));
  expect(events).toEqual([
    ["thread.started", "r7", undefined],
    ["thread.started", "r8", undefined],
    ["thread.completed", "r8", "completed"],
  ]);

  // Two queued runs (r10, r11) behind active r9: when r9 ends interrupted first, activeRunStatus="queued"
  // suppresses spurious thread.started for r10 and r11; when r10 genuinely starts while r11 is still queued,
  // activeRunStatus="running" emits thread.started for r10.
  events.length = 0;
  push(BEFORE + 20, running("c", 20, "r9", 9));
  push(BEFORE + 21, row("c", 21, run("r11", "queued", 11), { status: "running", activeRunId: "r9", activeRunStatus: "running" }));
  push(BEFORE + 22, row("c", 22, run("r11", "queued", 11), { status: "running", activeRunId: "r10", activeRunStatus: "queued" }));
  push(BEFORE + 23, row("c", 23, run("r11", "queued", 11), { status: "running", activeRunId: "r11" }));
  push(
    BEFORE + 24,
    row("c", 24, run("r9", "interrupted", 9, { end: "requested", endedBy: "watchdog", failure: { class: "process_exited", message: "watchdog", retries: 0 } }), {
      status: "interrupted",
    }),
  );
  expect(events).toEqual([
    ["thread.started", "r9", undefined],
    ["thread.interrupted", "r9", "requested"],
  ]);

  events.length = 0;
  push(BEFORE + 25, running("c", 25, "r12", 12));
  push(BEFORE + 26, row("c", 26, run("r14", "queued", 14), { status: "running", activeRunId: "r12", activeRunStatus: "running" }));
  push(BEFORE + 27, row("c", 27, run("r14", "queued", 14), { status: "running", activeRunId: "r13", activeRunStatus: "queued" }));
  push(BEFORE + 28, row("c", 28, run("r14", "queued", 14), { status: "running", activeRunId: "r13", activeRunStatus: "running" }));
  expect(events).toEqual([
    ["thread.started", "r12", undefined],
    ["thread.started", "r13", undefined],
  ]);
});

