// The usage layer (crates/fleetd/src/hub/usage/{state,service_tests,calls}.rs tests).
import { describe, expect, test } from "bun:test";
import type { HubEvent } from "../src/shared/contracts.ts";
import type { LoginLimit } from "../src/shared/node_link.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { capacityLost, classifyLimit, limitData } from "../src/hub/usage/classify.ts";
import { Usage, type UsageLog } from "../src/hub/usage/service.ts";
import { LEAD_RESUME_EVERY_MS, registerLeadCalls } from "../src/hub/usage/calls.ts";
import { register } from "../src/hub/usage/tools.ts";
import {
  brake,
  brakeText,
  breakerMessage,
  CHECK_BACKOFF_MS,
  type Owner,
  type ParkedKind,
  resumedEvent,
  UsageState,
} from "../src/hub/usage/state.ts";
import { parkedReason } from "../src/hub/orders/cards.ts";
import { usage } from "../src/hub/usage/wire.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { NewEvent, WaitInput } from "../src/hub/store/events.ts";
import { trim } from "../src/hub/store/new_event.ts";
import { isoMs } from "../src/hub/store/time.ts";
import { key, kit } from "./work-kit.ts";

const HOUR = 3_600_000;
const USAGE = ["usage_limit", "Claude usage limit reached. Send the message again once the limit resets."] as const;

/** thread.usage_limited as the executor builds it from a failed summary. */
function limited(seq: number, atMs: number, thread: string, [cls, message]: readonly [string, string], reset?: number): HubEvent {
  const limit = classifyLimit({
    errorClass: cls,
    ...(reset !== undefined ? { resetAt: isoMs(reset) } : {}),
    at: isoMs(atMs),
    model: "claude-opus-5-5",
  });
  return {
    seq,
    at: isoMs(atMs),
    type: "thread.usage_limited",
    machineId: "lab-a",
    threadId: thread,
    summary: `${thread} hit a usage limit`,
    data: { error: { class: cls, message }, ...(limit ? limitData(limit) : {}) },
  } as HubEvent;
}

const appended = (seq: number, e: NewEvent): HubEvent => ({ ...e, seq }) as HubEvent;

test("capacity loss needs a provider limit, a long cooldown or a credit refusal", () => {
  const rate = (reset?: number) => limited(1, 0, "thread", ["rate_limit", "HTTP 429"], reset);
  expect(capacityLost(rate())).toBeFalse();
  expect(capacityLost(rate(HOUR - 1))).toBeFalse();
  expect(capacityLost(rate(HOUR))).toBeTrue();
  expect(capacityLost(limited(1, 0, "thread", ["rate_limit", "HTTP 429 Retry-After: 3600"]))).toBeTrue();
  expect(capacityLost(limited(1, 0, "thread", ["rate_limit", "HTTP 429 Retry-After: 60"]))).toBeFalse();
  expect(capacityLost(limited(1, 0, "thread", USAGE))).toBeTrue();
  expect(capacityLost(limited(1, 0, "thread", ["pool_exhausted", "no available account"]))).toBeTrue();
  const failed = (message: string) => appended(2, { at: isoMs(0), type: "thread.failed", summary: message, data: { error: { class: "invalid_request", message } } });
  expect(capacityLost(failed("Your credit balance is too low"))).toBeTrue();
  expect(capacityLost(failed("Account on hold"))).toBeFalse();
  expect(capacityLost(failed("Invalid model"))).toBeFalse();
});

test("capacity follows the model and login, not short rate limits or other accounts", () => {
  const state = new UsageState();
  const opus = "claude-opus-5-5";
  state.apply(limited(1, 0, "first", ["rate_limit", "HTTP 429"], 10_000), undefined, undefined);
  expect(state.outOfCapacity("lab-a", opus, 0)).toBeFalse();
  state.apply(limited(2, 1, "first", USAGE, HOUR), undefined, undefined);
  expect(state.outOfCapacity("lab-a", opus, 2)).toBeTrue();
  expect(state.outOfCapacity("lab-a", "claude-sonnet-5-5", 2)).toBeFalse();
  expect(state.outOfCapacity("lab-a", opus, HOUR)).toBeFalse();
  state.apply(limited(3, 2, "second", ["usage_limit", "You're out of usage credits"]), undefined, "hub");
  expect(state.outOfCapacity("lab-a@hub", "claude-sonnet-5-5", 3)).toBeTrue();
  expect(state.outOfCapacity("lab-a@hub", opus, 3, true)).toBeFalse();
  expect(state.outOfCapacity("lab-a@someone", opus, 3)).toBeFalse();
});

const owner = (kind: ParkedKind, taskId?: string): Owner => ({ kind, ...(taskId ? { taskId } : {}) });

describe("state", () => {
  test("legacy provider notices restore the named breaker and resume without moving a machine pause", () => {
    const state = new UsageState();
    const model = "gpt-6.3-astra";
    const parked = { leads: 1, tasks: 1 };
    const legacy = (login: string) => appended(1, {
      at: isoMs(0), type: "usage.breaker", machineId: "devbox",
      summary: breakerMessage(login, "rate_limit", undefined, model, false, parked), data: { class: "rate_limit", model, parked },
    });
    for (const login of ["devbox@openai:hub", "devbox@google:p_aaaaaaaa"]) {
      state.apply(legacy(login), undefined, undefined);
      expect(state.gate(login, 0)).toBeDefined();
      expect(state.gate("devbox", 0)).toBeUndefined();
      const resume = resumedEvent(login, isoMs(1), [], true, "reset")!;
      state.apply(appended(2, { ...resume, data: { breakerCleared: true, by: "reset", threads: [] } }), undefined, undefined);
      expect(state.gate(login, 1)).toBeUndefined();
    }
    state.apply(legacy("devbox"), undefined, undefined);
    expect(state.gate("devbox", 0)).toBeDefined();
    expect(state.gate("devbox@openai:hub", 0)).toBeUndefined();
  });

  test("a large reset keeps its provider and breaker through event log trimming", () => {
    const sent = Array.from({ length: 23 }, (_, index) => ({
      threadId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, kind: "review" as const, taskId: `T${10000 + index}`,
    }));
    const reset = trim(resumedEvent("devbox@openai:hub", isoMs(1), sent, true, "reset")!);
    expect(reset.data).toMatchObject({ modelAccountKey: "openai:hub", breakerCleared: true, by: "reset" });
    expect(reset.summary).toContain("23 parked threads");
  });

  test("trips one breaker on two same-class limits within 10 minutes and resumes lead, review, write at the reset", () => {
    const s = new UsageState();
    const reset = 2 * HOUR;
    s.apply(limited(1, 0, "t2", USAGE, reset), owner("write", "T1"), undefined);
    expect(s.trip("lab-a", isoMs(0))).toBeUndefined();
    expect(s.gate("lab-a", 0)).toBeUndefined();
    s.apply(limited(2, 60_000, "t1", USAGE, reset), owner("lead"), undefined);
    const [event, until] = s.trip("lab-a", isoMs(60_000))!;
    expect(until).toBe(isoMs(reset));
    expect((event.data as Record<string, unknown>).parked).toEqual({ leads: 1, tasks: 1 });
    s.apply(appended(3, event), undefined, undefined);
    expect(s.trip("lab-a", isoMs(60_000))).toBeUndefined();
    s.apply(limited(4, 120_000, "t3", USAGE, reset), owner("review", "T2"), undefined);
    expect(s.countsOn("lab-a")).toEqual({ leads: 1, tasks: 2 });
    expect(s.gate("lab-a", 120_000)).toBe("usage: paused until Thu 02:00 UTC (usage limit on lab-a's login)");
    expect(s.hold({ machineId: "lab-a", threadId: "t9" }, undefined, 120_000)).toBeDefined();
    expect(s.due(reset - 1)).toEqual([]);
    const due = s.due(reset);
    expect(due.length).toBe(1);
    expect(due[0]?.breakerCleared).toBe(true);
    expect(s.takeInOrder(due[0]!.threads).map((p) => p.thread.threadId)).toEqual(["t1", "t3", "t2"]);
    expect(s.gate("lab-a", reset)).toBeUndefined();
  });

  test("a limit on one account pauses only the work on it", () => {
    const alice = "p_aaaaaaaa";
    const s = new UsageState();
    const reset = 2 * HOUR;
    s.apply(limited(1, 0, "t1", USAGE, reset), owner("write", "T1"), alice);
    s.apply(limited(2, 60_000, "t2", USAGE, reset), owner("write", "T2"), alice);
    expect(s.trip("lab-a", isoMs(60_000))).toBeUndefined();
    const [event, until] = s.trip(`lab-a@${alice}`, isoMs(60_000))!;
    expect(until).toBe(isoMs(reset));
    expect(event.machineId).toBe("lab-a");
    expect((event.data as Record<string, unknown>).account).toEqual({ kind: "person", personId: alice });
    expect(event.summary).toContain(`${alice}'s subscription on lab-a`);
    const breaker = appended(3, event);
    const replayed = new UsageState();
    for (const e of [limited(1, 0, "t1", USAGE, reset), limited(2, 60_000, "t2", USAGE, reset)]) {
      replayed.apply(e, owner("write"), alice);
    }
    for (const state of [s, replayed]) {
      state.apply(breaker, undefined, undefined);
      expect(state.gate(`lab-a@${alice}`, 60_000)).toBeDefined();
      expect(state.gate("lab-a", 60_000)).toBeUndefined();
      expect(state.gate("lab-a@hub", 60_000)).toBeUndefined();
    }
    const bob = { machineId: "lab-a", threadId: "t9" };
    expect(s.hold(bob, "hub", 60_000)).toBeUndefined();
    expect(s.hold(bob, alice, 60_000)).toBeDefined();
    expect(s.countsOn(`lab-a@${alice}`).tasks).toBe(2);
    expect(s.countsOn("lab-a").tasks).toBe(0);
    const due = s.due(reset);
    expect(due.map((d) => d.machineId)).toEqual([`lab-a@${alice}`]);
    const resumed = resumedEvent(due[0]!.machineId, isoMs(reset), [], true, "reset")!;
    expect(resumed.machineId).toBe("lab-a");
    expect(((resumed.data as Record<string, any>).account as Record<string, string>).personId).toBe(alice);
    s.apply(appended(4, resumed), undefined, undefined);
    expect(s.gate(`lab-a@${alice}`, reset)).toBeUndefined();
  });
});

describe("a proxy's reset", () => {
  // CLIProxyAPI's 429 when every credential for the model cools down, as claude shows it: the reset is the pool's
  // earliest credential's, which a credential added or let go of makes moot.
  const PROXY = ["rate_limit", "All credentials for model claude-opus-5-5 are cooling down (reset after 46h33m24s)"] as const;
  const reset = 46 * HOUR;
  const proxied = (seq: number, atMs: number, thread: string): HubEvent => {
    const limit = classifyLimit({ errorClass: "rate_limit", resetAt: isoMs(reset), at: isoMs(atMs), model: "claude-opus-5-5", failureModel: "claude-opus-5-5" })!;
    return { ...limited(seq, atMs, thread, PROXY), data: { error: { class: PROXY[0], message: PROXY[1] }, ...limitData(limit) } } as HubEvent;
  };

  test("is checked on the backoff, and a turn that gets through clears it long before the reset", () => {
    const s = new UsageState();
    s.apply(proxied(1, 0, "t1"), owner("write", "T1"), "hub");
    s.apply(proxied(2, 60_000, "t2"), owner("lead"), "hub");
    const [event, next] = s.trip("lab-a@hub", isoMs(60_000))!;
    expect(next).toBe(isoMs(120_000));
    expect((event.data as Record<string, unknown>).until).toBe(isoMs(reset));
    expect(event.summary).toContain("it says it resets Fri 22:00 UTC; checking again shortly");
    s.apply(appended(3, event), undefined, undefined);
    expect(s.gate("lab-a@hub", 60_000)).toBe(
      "usage: paused until Fri 22:00 UTC (rate limit on the workspace's API key on lab-a), checking again shortly",
    );
    const [due] = s.due(120_000);
    expect([due?.check, due?.breakerCleared, due?.threads.length]).toEqual([true, false, 2]);
    // The check's thread runs a whole turn (its start unparks it): the proxy serves again.
    s.apply({ seq: 4, at: isoMs(130_000), type: "thread.started", machineId: "lab-a", threadId: "t2" } as HubEvent, undefined, "hub");
    const done = { seq: 5, at: isoMs(140_000), type: "thread.completed", machineId: "lab-a", threadId: "t2" } as HubEvent;
    const lifted = s.liftedBy(done, "hub")!;
    expect([lifted.breakerCleared, lifted.threads.map((p) => p.thread.threadId)]).toEqual([true, ["t1"]]);
    expect(s.outOfCapacity("lab-a@hub", "claude-sonnet-5-5", 140_000)).toBeTrue();
    s.apply(done, undefined, "hub");
    s.apply(appended(6, resumedEvent(lifted.machineId, isoMs(141_000), [], lifted.breakerCleared, "turn")!), undefined, undefined);
    expect(s.outOfCapacity("lab-a@hub", "claude-opus-5-5", 142_000)).toBeFalse();
  });

  test("a login's own reset still waits for itself", () => {
    const s = new UsageState();
    s.apply(limited(1, 0, "t1", USAGE, reset), owner("write", "T1"), "hub");
    s.apply(limited(2, 60_000, "t2", USAGE, reset), owner("write", "T2"), "hub");
    const [event, next] = s.trip("lab-a@hub", isoMs(60_000))!;
    expect(next).toBe(isoMs(reset));
    s.apply(appended(3, event), undefined, undefined);
    expect(s.recheckProxyResets(60_000)).toEqual([]);
    expect(s.due(reset - 1)).toEqual([]);
  });

  test("one kept from before such resets were checked gets its first check now", () => {
    const s = new UsageState();
    s.apply(proxied(1, 0, "t1"), owner("write", "T1"), "hub");
    s.apply(proxied(2, 60_000, "t2"), owner("lead"), "hub");
    // The breaker as an older fleetd wrote it: the proxy's reset alone, no check.
    const [event] = s.trip("lab-a@hub", isoMs(60_000))!;
    const data = { ...(event.data as Record<string, unknown>) };
    delete data.checkAt;
    s.apply(appended(3, { ...event, data }), undefined, undefined);
    expect(s.due(HOUR)).toEqual([]);
    expect(s.recheckProxyResets(HOUR)).toEqual([isoMs(HOUR)]);
    expect(s.recheckProxyResets(HOUR)).toEqual([]);
    const [due] = s.due(HOUR);
    expect([due?.check, due?.threads.length]).toEqual([true, 2]);
  });
});

describe("pool_exhausted recheck", () => {
  const POOL = ["pool_exhausted", "503 auth_unavailable: no auth available (providers=claude, model=claude-opus-5-5)"] as const;
  const poolHit = (seq: number, atMs: number, thread: string, reset?: number): HubEvent => {
    const limit = classifyLimit({
      errorClass: "pool_exhausted",
      ...(reset !== undefined ? { resetAt: isoMs(reset) } : {}),
      at: isoMs(atMs),
      model: "claude-opus-5-5",
    })!;
    return { ...limited(seq, atMs, thread, POOL), data: { error: { class: POOL[0], message: POOL[1] }, ...limitData(limit) } } as HubEvent;
  };

  test("trips on one hit, probes on the backoff, backs off while still exhausted, and lifts on a completed turn", () => {
    const s = new UsageState();
    s.apply(poolHit(1, 0, "t1"), owner("write", "T1"), "hub");
    const [event, next] = s.trip("lab-a@hub", isoMs(0))!;
    expect(next).toBe(isoMs(CHECK_BACKOFF_MS[0]));
    expect((event.data as Record<string, unknown>).checkAt).toBe(isoMs(CHECK_BACKOFF_MS[0]));
    expect(event.summary).toContain("checking again shortly");
    s.apply(appended(2, event), undefined, undefined);
    expect(s.gate("lab-a@hub", 0)).toBe("usage: paused (your proxy has no account for claude-opus-5-5), checking again shortly");
    expect(parkedReason(s.parked({ machineId: "lab-a", threadId: "t1" })!)).toBe("proxy has no account: checking again at 00:01");

    // First check fires at 1m; a second parked thread waits while t1 is probed.
    s.apply(poolHit(3, 10_000, "t2"), owner("write", "T2"), "hub");
    expect(s.due(CHECK_BACKOFF_MS[0] - 1)).toEqual([]);
    const [firstDue] = s.due(CHECK_BACKOFF_MS[0]);
    expect([firstDue?.check, firstDue?.breakerCleared, firstDue?.threads.length]).toEqual([true, false, 2]);

    // Check sends t1; t1 hits pool_exhausted again -> backs off by CHECK_BACKOFF_MS[1] (2m).
    const probe1 = resumedEvent("lab-a@hub", isoMs(CHECK_BACKOFF_MS[0]), [{ threadId: "t1", kind: "write", taskId: "T1" }], false, "check")!;
    s.apply(appended(4, probe1), undefined, undefined);
    const failedAt = CHECK_BACKOFF_MS[0] + 5_000;
    s.apply(poolHit(5, failedAt, "t1"), owner("write", "T1"), "hub");
    expect(s.due(failedAt + CHECK_BACKOFF_MS[1] - 1)).toEqual([]);
    const [secondDue] = s.due(failedAt + CHECK_BACKOFF_MS[1]);
    expect([secondDue?.check, secondDue?.breakerCleared]).toEqual([true, false]);

    // When a probe turn completes, the breaker clears and the remaining parked thread resumes.
    const startedAt = failedAt + CHECK_BACKOFF_MS[1] + 1_000;
    s.apply({ seq: 6, at: isoMs(startedAt), type: "thread.started", machineId: "lab-a", threadId: "t1" } as HubEvent, undefined, "hub");
    const done = { seq: 7, at: isoMs(startedAt + 2_000), type: "thread.completed", machineId: "lab-a", threadId: "t1" } as HubEvent;
    const lifted = s.liftedBy(done, "hub")!;
    expect([lifted.breakerCleared, lifted.threads.map((p) => p.thread.threadId)]).toEqual([true, ["t2"]]);
  });

  test("honors a sooner proxy reset and bounds a later one with backoff probes", () => {
    const soon = new UsageState();
    soon.apply(poolHit(1, 0, "t1", 30_000), owner("write", "T1"), "hub");
    const [soonEvent, soonNext] = soon.trip("lab-a@hub", isoMs(0))!;
    expect(soonNext).toBe(isoMs(30_000));
    soon.apply(appended(2, soonEvent), undefined, undefined);
    expect(soon.due(29_999)).toEqual([]);
    const [soonDue] = soon.due(30_000);
    expect([soonDue?.check, soonDue?.breakerCleared, soonDue?.threads.length]).toEqual([false, true, 1]);

    const later = new UsageState();
    later.apply(poolHit(1, 0, "t1", 4 * HOUR), owner("write", "T1"), "hub");
    const [laterEvent, laterNext] = later.trip("lab-a@hub", isoMs(0))!;
    expect(laterNext).toBe(isoMs(CHECK_BACKOFF_MS[0]));
    expect((laterEvent.data as Record<string, unknown>).until).toBe(isoMs(4 * HOUR));
    later.apply(appended(2, laterEvent), undefined, undefined);
    const [probeDue] = later.due(CHECK_BACKOFF_MS[0]);
    expect([probeDue?.check, probeDue?.breakerCleared]).toEqual([true, false]);
  });

  test("a legacy pool_exhausted breaker without checkAt gets checked on startup", () => {
    const s = new UsageState();
    s.apply(poolHit(1, 0, "t1"), owner("write", "T1"), "hub");
    const [event] = s.trip("lab-a@hub", isoMs(0))!;
    const data = { ...(event.data as Record<string, unknown>) };
    delete data.checkAt;
    delete data.proxy;
    s.apply(appended(2, { ...event, data }), undefined, undefined);
    expect(s.due(HOUR)).toEqual([]);
    expect(s.recheckProxyResets(HOUR)).toEqual([isoMs(HOUR)]);
    expect(s.recheckProxyResets(HOUR)).toEqual([]);
    const [due] = s.due(HOUR);
    expect([due?.check, due?.breakerCleared, due?.threads.length]).toEqual([true, false, 1]);
  });
});

describe("the soft brake", () => {
  const agreed = (limits: LoginLimit[], braked: boolean, nowMs: number) => brake(limits, braked, nowMs, nowMs);
  const window = (kind: string, used: number | undefined, status: string, resetMs: number): LoginLimit => ({
    limitType: kind,
    ...(used !== undefined ? { utilization: used } : {}),
    resetsAt: isoMs(resetMs),
    status,
    observedAt: isoMs(0),
  });
  const text = (b: ReturnType<typeof brake>, m: string) => (b ? brakeText(b, m) : undefined);

  test("pauses at 90% and lifts below 85% or at the reset", () => {
    const reset = 14 * HOUR;
    const at = (used: number, braked: boolean) => agreed([window("five_hour", used, "allowed", reset)], braked, 0);
    expect(at(0.89, false)).toBeUndefined();
    expect(text(at(0.91, false), "builder-1")).toBe(
      "Paused new agents: 5-hour limit 91% on builder-1 as of Thu 00:00 UTC, resets Thu 14:00 UTC (pauses at 90%, lifts below 85%)",
    );
    expect(at(0.87, true)).toBeDefined();
    expect(at(0.84, true)).toBeUndefined();
    expect(agreed([window("five_hour", 0.95, "allowed", reset)], true, reset)).toBeUndefined();
  });
});

/** 2026-10-25T22:40:38Z. */
const T0 = 1_792_968_038_000;
const COOLDOWN = "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down";

/** An in-memory log, a manual clock whose sleeps resolve as it moves, and the "continue"s sent. */
class Fake implements UsageLog {
  events: HubEvent[] = [];
  sent: string[] = [];
  ms = T0;
  private sleepers: { due: number; resolve: () => void }[] = [];

  push(atMs: number, type: string, thread: string, data: Record<string, unknown>) {
    this.events.push({
      seq: this.events.length + 1,
      at: isoMs(atMs),
      type,
      machineId: "devbox",
      threadId: thread,
      summary: `${thread} ${type}`,
      data,
    } as HubEvent);
    this.wake();
  }
  limited(atMs: number, thread: string, cls: string, resetMs?: number, failureModel?: string) {
    const limit = classifyLimit({
      errorClass: cls,
      ...(resetMs !== undefined ? { resetAt: isoMs(resetMs) } : {}),
      at: isoMs(atMs),
      model: "claude-opus-5-5",
      ...(failureModel ? { failureModel } : {}),
    })!;
    this.push(atMs, "thread.usage_limited", thread, { status: "failed", error: { class: cls, message: COOLDOWN }, ...limitData(limit) });
  }
  cooldown(atMs: number, thread: string) {
    this.limited(atMs, thread, "rate_limit", undefined, "claude-opus-5-5");
  }
  turn(atMs: number, type: string, thread: string) {
    this.push(atMs, type, thread, { status: "running", model: "claude-opus-5-5" });
  }
  last(type: string) {
    return this.events.findLast((e) => e.type === type);
  }

  append(e: NewEvent): HubEvent {
    const event = { ...e, seq: this.events.length + 1 } as HubEvent;
    this.events.push(event);
    this.wake();
    return event;
  }
  head() {
    return this.events.length;
  }
  private waiters: (() => void)[] = [];
  /** As the real log: returns at once with what matches, else waits for the next append (or the signal). */
  async wait(input: WaitInput, signal?: AbortSignal) {
    const page = () => ({
      events: this.events.slice(input.cursor ?? 0).filter((e) => input.types?.includes(e.type)),
      cursor: this.events.length,
      more: false,
    });
    while (input.timeoutSec > 0 && page().events.length === 0 && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    return page();
  }
  private wake() {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }
  sleep(ms: number) {
    return new Promise<void>((resolve) => this.sleepers.push({ due: this.ms + ms, resolve }));
  }
  clearSleepers() {
    this.sleepers = [];
  }
  /** Moves the clock and lets the woken timers run. */
  async advance(ms: number) {
    await settle();
    this.ms += ms;
    const due = this.sleepers.filter((s) => s.due <= this.ms);
    this.sleepers = this.sleepers.filter((s) => s.due > this.ms);
    for (const s of due) s.resolve();
    await settle();
  }
}

/** Lets queued timers and ops run to their next sleep. */
async function settle() {
  for (let i = 0; i < 20; i++) await Bun.sleep(0);
}

const OWNERS: Record<string, Owner> = {
  lead: { kind: "lead" },
  w1: { kind: "write", taskId: "T1" },
  w2: { kind: "write", taskId: "T2" },
  r1: { kind: "review", taskId: "T3" },
};

function service() {
  const fake = new Fake();
  const u = new Usage({
    events: fake,
    clock: { now: () => fake.ms },
    sleep: (ms) => fake.sleep(ms),
    ownerOf: (t) => OWNERS[t.threadId],
    stillParked: () => true,
    accountOf: () => undefined,
    sendContinue: async (t) => void fake.sent.push(t.threadId),
  });
  return { fake, u };
}


describe("the service", () => {
  test("a large account move records every delivered limit across size-bounded resume events", async () => {
    const fake = new Fake();
    let spare = false;
    const meter = new Usage({
      events: fake,
      clock: { now: () => fake.ms },
      sleep: (ms) => fake.sleep(ms),
      ownerOf: () => OWNERS.w1,
      stillParked: () => true,
      accountOf: () => "p_aaaaaaaa",
      movesOn: () => spare,
      sendContinue: async (thread) => void fake.sent.push(thread.threadId),
    });
    const threads = Array.from({ length: 23 }, () => crypto.randomUUID());
    for (const id of threads.slice(0, -1)) fake.limited(T0, id, "usage_limit", T0 + HOUR);
    await meter.drain();
    spare = true;
    fake.limited(T0, threads.at(-1)!, "usage_limit", T0 + HOUR);
    await meter.drain();
    expect(fake.sent).toEqual(threads);
    const listed = fake.events.filter(event => event.type === "usage.resumed")
      .flatMap(event => (trim(event).data as { threads: { limitSeq: number }[] }).threads);
    expect(listed.map(entry => entry.limitSeq)).toEqual(fake.events.filter(event => event.type === "thread.usage_limited").map(event => event.seq));
  });

  test("short throttles pause a plan without moving work to a paid key", async () => {
    const fake = new Fake();
    const person = "p_aaaaaaaa";
    const meter: Usage = new Usage({
      events: fake,
      clock: { now: () => fake.ms },
      sleep: (ms) => fake.sleep(ms),
      ownerOf: () => OWNERS.lead,
      stillParked: () => true,
      accountOf: () => person,
      movesOn: () => meter.limited(person) !== undefined,
      sendContinue: async (thread) => void fake.sent.push(thread.threadId),
    });
    for (const id of ["w1", "w2"]) fake.limited(T0, id, "rate_limit", T0 + 10_000);
    await meter.drain();
    expect(meter.gateFor("devbox", person)).toBeDefined();
    expect(meter.limited(person)).toBeUndefined();
    expect(fake.sent).toEqual([]);
  });

  for (const replay of [false, true]) test(`a parked turn uses the first account to reset (restart: ${replay})`, async () => {
    const fake = new Fake();
    const first = "p_aaaaaaaa";
    const second = `${first}.${"a".repeat(32)}`;
    let active = first;
    const other = () => active === first ? second : first;
    const create = (): Usage => new Usage({
      events: fake,
      clock: { now: () => fake.ms },
      sleep: (ms) => fake.sleep(ms),
      ownerOf: () => OWNERS.lead,
      stillParked: () => true,
      accountOf: () => active,
      movesOn: () => !!meter.limited(active) && !meter.limited(other()),
      sendContinue: async () => {
        active = other();
        fake.sent.push(active);
      },
    });
    let meter = create();
    const hit = async (reset: number) => {
      fake.push(fake.ms, "thread.usage_limited", "lead", { usageAccount: active, usageClass: "usage_limit", resumeAt: isoMs(reset) });
      await meter.drain();
    };
    await hit(T0 + 300_000);
    await hit(T0 + HOUR);
    expect(fake.sent).toEqual([second]);
    const stop = new AbortController();
    if (replay) {
      fake.clearSleepers();
      meter = create();
      void meter.serve(stop.signal);
    }
    await fake.advance(300_000);
    stop.abort();
    expect(fake.sent).toEqual([second, first]);
    expect(meter.parkedOf({ machineId: "devbox", threadId: "lead" })).toBeUndefined();
  });


  test("a replay at start rebuilds the pause and fires its reset", async () => {
    const { fake, u } = service();
    const reset = T0 + HOUR;
    fake.limited(T0, "w1", "usage_limit", reset);
    fake.limited(T0 + 500, "r1", "usage_limit", reset);
    await u.drain();
    const breaker = fake.last("usage.breaker")!;
    // A new hub over the same log, the old one gone with its timers.
    fake.events = fake.events.filter((e) => e.seq <= breaker.seq);
    fake.clearSleepers();
    const again = new Usage({
      events: fake,
      clock: { now: () => fake.ms },
      sleep: (ms) => fake.sleep(ms),
      ownerOf: (t) => OWNERS[t.threadId],
      stillParked: () => true,
      accountOf: () => undefined,
      sendContinue: async (t) => void fake.sent.push(t.threadId),
    });
    const stop = new AbortController();
    void again.serve(stop.signal);
    await settle();
    expect(again.gate("devbox")).toBe("usage: paused until Sun 23:40 UTC (usage limit on devbox's login)");
    await fake.advance(HOUR);
    expect(fake.sent).toEqual(["r1", "w1"]);
    expect(again.gate("devbox")).toBeUndefined();
    stop.abort();
  });

  test("a start checks a proxy's reset an older hub left to wait for itself", async () => {
    const { fake, u } = service();
    const reset = T0 + 46 * HOUR;
    fake.limited(T0, "w1", "rate_limit", reset, "claude-opus-5-5");
    fake.limited(T0 + 500, "r1", "rate_limit", reset, "claude-opus-5-5");
    await u.drain();
    const breaker = fake.last("usage.breaker")!;
    expect((breaker.data as Record<string, unknown>).checkAt).toBeDefined();
    // The log as an older hub wrote it: the breaker with the proxy's reset alone.
    fake.events = fake.events.filter((e) => e.seq <= breaker.seq);
    const data = { ...(breaker.data as Record<string, unknown>) };
    delete data.checkAt;
    fake.events[breaker.seq - 1] = { ...breaker, data } as HubEvent;
    fake.clearSleepers();
    fake.ms += HOUR;
    const again = new Usage({
      events: fake,
      clock: { now: () => fake.ms },
      sleep: (ms) => fake.sleep(ms),
      ownerOf: (t) => OWNERS[t.threadId],
      stillParked: () => true,
      accountOf: () => undefined,
      sendContinue: async (t) => void fake.sent.push(t.threadId),
    });
    const stop = new AbortController();
    void again.serve(stop.signal);
    await settle();
    await fake.advance(0);
    // One thread is tried, not the whole queue; it runs a whole turn, and the rest go on.
    expect(fake.sent).toEqual(["r1"]);
    fake.turn(fake.ms + 1000, "thread.started", "r1");
    fake.turn(fake.ms + 2000, "thread.completed", "r1");
    await again.drain();
    expect(fake.sent).toEqual(["r1", "w1"]);
    expect(again.gate("devbox")).toBeUndefined();
    stop.abort();
  });

  test("a pool_exhausted breaker probes on the backoff and clears by itself (and clears unchecked with nothing parked)", async () => {
    const { fake, u } = service();
    fake.limited(T0, "w1", "pool_exhausted", undefined, "claude-opus-5-5");
    await u.drain();
    expect(u.gate("devbox")).toContain("checking again shortly");
    // 1m later: probes w1, which is still pool_exhausted -> backs off to 2m.
    await fake.advance(CHECK_BACKOFF_MS[0]);
    expect(fake.sent).toEqual(["w1"]);
    fake.limited(fake.ms + 1000, "w1", "pool_exhausted", undefined, "claude-opus-5-5");
    await u.drain();
    expect(u.gate("devbox")).toBeDefined();
    // Before 2m: no second probe.
    await fake.advance(CHECK_BACKOFF_MS[1]);
    expect(fake.sent).toEqual(["w1"]);
    // At 2m from the failed probe: probes w1 again, which completes -> breaker lifts.
    await fake.advance(1000);
    expect(fake.sent).toEqual(["w1", "w1"]);
    fake.turn(fake.ms + 1000, "thread.started", "w1");
    fake.turn(fake.ms + 2000, "thread.completed", "w1");
    await u.drain();
    expect(u.gate("devbox")).toBeUndefined();

    // With no parked thread left (unowned thread tripped it), the first check clears it unchecked.
    fake.limited(fake.ms + 5000, "unowned", "pool_exhausted", undefined, "claude-opus-5-5");
    await u.drain();
    expect(u.gate("devbox")).toBeDefined();
    await fake.advance(CHECK_BACKOFF_MS[0]);
    expect(u.gate("devbox")).toBeUndefined();
  });
});

describe("the hub's tools and lead call", () => {
  test("usage_status and usage_resume over the hub, and a lead's resume on any machine of its workspace, once per 10 minutes each", async () => {
    const { hub, tools, clock, ok, refused } = kit(T0);
    register(tools);
    store(hub).machineUpsert({ machineId: "devbox", name: "devbox", status: "online" } as never);
    const log = events(hub);
    for (const [i, thread] of ["w1", "w2"].entries()) {
      log.append({
        at: isoMs(T0 + i * 1000),
        type: "thread.usage_limited",
        machineId: "devbox",
        threadId: thread,
        summary: "hit the usage limit",
        data: { usageClass: "usage_limit", resumeAt: isoMs(T0 + HOUR) },
      });
    }
    await usage(hub).drain();
    const status = await ok(key("read"), "usage_status", {});
    expect(status.machines.map((m: any) => [m.machineId, m.login, m.breaker.state])).toEqual([["devbox", "unknown", "open"]]);
    expect(status.next).toStartWith("Paused: devbox.");
    expect(await refused(key("read"), "usage_status", { machineId: "nope" })).toBe("not_found");

    registerLeadCalls(hub);
    const caller = {
      projectRef: { machineId: "devbox", projectId: "app" },
      by: "lead:devbox/app",
      agent: { kind: "lead" },
    } as never;
    const call = (machineId?: string) =>
      leadCalls(hub).handler("usage_resume")!(caller, { op: "usage_resume", ...(machineId ? { machineId } : {}) } as never);
    // Any machine of the workspace (the hub's own machines), never one it doesn't know: another workspace's or none.
    store(hub).machineUpsert({ machineId: "mac", name: "mac", status: "online" } as never);
    // The refusal names the machines it may lift instead (a lead has no tool that lists them).
    await expect(call("other")).rejects.toMatchObject({
      message: "No machine other in this workspace.",
      fix: "This workspace's machines: devbox, mac; a lead may lift the pause on any of them.",
    });
    expect(await call("mac")).toMatchObject({ machineId: "mac", resumed: 0, breakerCleared: false });
    const first = (await call()) as Record<string, unknown>;
    expect(first).toMatchObject({ machineId: "devbox", resumed: 0, breakerCleared: true });
    clock.ms += LEAD_RESUME_EVERY_MS - 1;
    await expect(call()).rejects.toThrow("You resumed devbox at");
    const resumed = await ok(key("operate"), "usage_resume", { machineId: "devbox" });
    expect([resumed.resumed, resumed.status.breaker.state]).toEqual([0, "closed"]);
  });
});
