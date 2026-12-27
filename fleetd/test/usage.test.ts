// The usage layer (crates/fleetd/src/hub/usage/{state,service_tests,calls}.rs tests).
import { describe, expect, test } from "bun:test";
import { aiModel, capacityAlternatives, catalogOf, type RunsOn } from "../src/shared/ai_models.ts";
import type { HubEvent } from "../src/shared/contracts.ts";
import type { LoginLimit } from "../src/shared/node_link.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { classifyLimit, limitData } from "../src/hub/usage/classify.ts";
import { Usage, type UsageLog } from "../src/hub/usage/service.ts";
import { LEAD_RESUME_EVERY_MS, registerLeadCalls } from "../src/hub/usage/calls.ts";
import { register } from "../src/hub/usage/tools.ts";
import { brake, brakeText, CHECK_BACKOFF_MS, type Owner, UsageState } from "../src/hub/usage/state.ts";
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

test("capacity recovery never switches leads or writers into or out of Grok Build", () => {
  const pick = (model: string): RunsOn => ({ model, effort: "high", fast: false });
  const grok = pick("grok-4.7");
  const claude = pick("claude-opus-5-5");
  const codex = pick("gpt-6.3-astra");
  const models = ["claude", "openai", "xai"].flatMap(company => catalogOf(company))
    .filter(model => [grok.model, claude.model, codex.model].includes(model.id)).map(model => aiModel(model));
  expect(models).toHaveLength(3);
  expect(capacityAlternatives(grok, claude, models)).toEqual([]);
  expect(capacityAlternatives(pick("xai/custom"), codex, models)).toEqual([]);
  expect(capacityAlternatives(claude, grok, models)).toEqual([codex]);
  expect(capacityAlternatives(claude, codex, models)).toEqual([codex]);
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
  success(thread: string) {
    this.turn(this.ms, "thread.started", thread);
    this.turn(this.ms, "thread.completed", thread);
  }
  proxyLimit(thread: string, reset = T0 + HOUR, cls = "usage_limit") {
    this.limited(this.ms, thread, cls, reset, "claude-opus-5-5");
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

function service(fake = new Fake(), probeQueued = false) {
  const u = new Usage({
    events: fake,
    clock: { now: () => fake.ms },
    sleep: (ms) => fake.sleep(ms),
    ownerOf: (t) => OWNERS[t.threadId],
    probeQueued: () => probeQueued,
    stillParked: () => true,
    accountOf: () => undefined,
    sendContinue: async (t) => void fake.sent.push(t.threadId),
  });
  return { fake, u };
}

describe("the service", () => {
  test("one proxy session stays on the empty account while others finish 36 turns in 20 minutes", async () => {
    const { fake, u } = service();
    const reset = T0 + 20 * 60_000;
    fake.proxyLimit("w1", reset);
    await u.drain();
    for (let i = 1; i <= 36; i++) {
      const before = fake.sent.length;
      await fake.advance(T0 + i * 33_000 - fake.ms);
      fake.success(i % 2 ? "w2" : "r1");
      await u.drain();
      if (fake.sent.length > before) {
        fake.turn(fake.ms, "thread.started", "w1");
        await fake.advance(1000);
        fake.proxyLimit("w1", reset);
        await u.drain();
      }
    }
    await fake.advance(reset - fake.ms - 1);
    expect(fake.sent.length).toBe(4);
    expect(fake.last("usage.breaker")).toBeUndefined();
    await fake.advance(1);
    expect(fake.sent).toEqual(Array(5).fill("w1"));
    expect(fake.last("usage.resumed")?.data).toMatchObject({ by: "reset" });
  });

  test("one successful turn releases every first proxy park at once", async () => {
    const { fake, u } = service();
    for (const id of ["w1", "lead", "r1"]) fake.proxyLimit(id);
    await u.drain();
    expect(u.gate("devbox")).toBeDefined();
    await fake.advance(1000);
    fake.success("w2");
    await u.drain();
    expect(fake.sent).toEqual(["lead", "r1", "w1"]);
    expect(u.gate("devbox")).toBeUndefined();
  });

  test("a successful retry, a later refusal and a different proxy limit each start fresh", async () => {
    const { fake, u } = service();
    const ids = ["lead", "r1", "w1"];
    for (const id of ids) fake.proxyLimit(id);
    fake.success("w2");
    await u.drain();
    for (const id of ids) fake.turn(T0, "thread.started", id);
    await fake.advance(1000);
    fake.turn(fake.ms, "thread.completed", "lead");
    fake.proxyLimit("lead");
    fake.proxyLimit("r1", T0 + HOUR, "rate_limit");
    await fake.advance(30_000);
    fake.proxyLimit("w1");
    fake.success("w2");
    await u.drain();
    expect(fake.sent).toEqual([...ids, ...ids]);
  });

  test("a lead's repeated refusal survives replay, skips a login check and still allows an explicit resume", async () => {
    const { fake, u } = service();
    fake.proxyLimit("lead");
    fake.success("w1");
    await u.drain();
    expect(fake.sent).toEqual(["lead"]);
    await fake.advance(1000);
    fake.proxyLimit("lead");
    fake.proxyLimit("r1");
    await u.drain();
    expect(u.gate("devbox")).toBeDefined();
    fake.clearSleepers();
    const again = service(fake).u;
    const stop = new AbortController();
    void again.serve(stop.signal);
    try {
      await fake.advance(60_000);
      expect(fake.sent).toEqual(["lead", "r1"]);
      fake.success("r1");
      await again.drain();
      expect(again.gate("devbox")).toBeUndefined();
      expect(fake.sent).toEqual(["lead", "r1"]);
      expect(await again.resumeAsLead("devbox", "lead:devbox/project", LEAD_RESUME_EVERY_MS)).toEqual({ resumed: 1 });
      expect(fake.sent).toEqual(["lead", "r1", "lead"]);
    } finally {
      stop.abort();
    }
  });

  test.each(["limited", "running", "queued"])("sessions resume together at reset while the login check is %s", async (status) => {
    const { fake, u } = service();
    fake.proxyLimit("lead", T0 + 90_000);
    fake.proxyLimit("w2", T0 + 90_000);
    fake.success("w1");
    await u.drain();
    await fake.advance(1000);
    fake.proxyLimit("r1", T0 + HOUR);
    fake.proxyLimit("lead", T0 + 90_000);
    fake.proxyLimit("w2", T0 + 90_000);
    await u.drain();
    await fake.advance(60_000);
    expect(fake.sent).toEqual(["lead", "w2", "r1"]);
    if (status === "running") fake.turn(fake.ms, "thread.started", "r1");
    if (status === "limited") fake.proxyLimit("r1", T0 + HOUR);
    await u.drain();
    // Replay schedules only one tick for the shared deadline.
    fake.clearSleepers();
    const again = service(fake, status === "queued").u;
    const stop = new AbortController();
    void again.serve(stop.signal);
    try {
      await fake.advance(29_000);
      expect(fake.sent).toEqual(["lead", "w2", "r1", "lead", "w2"]);
      expect(fake.last("usage.resumed")?.data).toMatchObject({ by: "reset", breakerCleared: true });
    } finally {
      stop.abort();
    }
  });

  test.each(["usage_limit", "rate_limit"])("a repeated %s without a reset keeps the previous deadline", async (cls) => {
    const { fake, u } = service();
    fake.proxyLimit("w1", T0 + 90_000, cls);
    fake.success("w2");
    await u.drain();
    fake.turn(fake.ms, "thread.started", "w1");
    await fake.advance(1000);
    fake.limited(fake.ms, "w1", cls, undefined, "claude-opus-5-5");
    await u.drain();
    await fake.advance(88_999);
    expect(fake.sent).toEqual(["w1"]);
    await fake.advance(1);
    expect(fake.sent).toEqual(["w1", "w1"]);
    expect(fake.last("usage.resumed")?.data).toMatchObject({ by: "reset" });
  });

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

  test("an added endpoint's limit pauses that endpoint's work alone, by its name", async () => {
    const fake = new Fake();
    const [acme, bolt] = ["@aaaaaaaa:local", "@bbbbbbbb:local"];
    const meter = new Usage({
      events: fake,
      clock: { now: () => fake.ms },
      sleep: (ms) => fake.sleep(ms),
      ownerOf: (t) => OWNERS[t.threadId],
      stillParked: () => true,
      accountOf: () => acme,
      endpointName: (account) => (account === acme ? "Acme" : undefined),
      sendContinue: async (thread) => void fake.sent.push(thread.threadId),
    });
    for (const id of ["w1", "w2"]) fake.push(T0, "thread.usage_limited", id, { usageAccount: acme, usageClass: "rate_limit", resumeAt: isoMs(T0 + HOUR) });
    await meter.drain();
    expect(meter.gateFor("devbox", acme)).toContain("Acme on devbox");
    for (const other of [bolt, undefined, "openai:local"]) expect(meter.gateFor("devbox", other)).toBeUndefined();
    await meter.reconnected(acme);
    await meter.drain();
    expect(meter.gateFor("devbox", acme)).toBeUndefined();
    expect(fake.sent.sort()).toEqual(["w1", "w2"]);
  });

  test("a parked turn uses the first account to reset after restart", async () => {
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
    fake.clearSleepers();
    meter = create();
    void meter.serve(stop.signal);
    await fake.advance(300_000);
    stop.abort();
    expect(fake.sent).toEqual([second, first]);
    expect(meter.parkedOf({ machineId: "devbox", threadId: "lead" })).toBeUndefined();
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
      sendContinue: async (thread, _id, queueTask) => {
        if (queueTask) return "queued";
        fake.sent.push(thread.threadId);
      },
    });
    const stop = new AbortController();
    void again.serve(stop.signal);
    await settle();
    await fake.advance(0);
    // One thread is tried, not the whole queue; it runs a whole turn, and the rest go on.
    expect(fake.sent).toEqual([]);
    expect(fake.last("usage.resumed")?.data).toMatchObject({ check: true, threads: [{ threadId: "r1", queued: true }] });
    fake.turn(fake.ms + 1000, "thread.started", "r1");
    fake.turn(fake.ms + 2000, "thread.completed", "r1");
    await again.drain();
    expect(fake.sent).toEqual([]);
    expect(fake.last("usage.resumed")?.data).toMatchObject({ threads: [{ threadId: "w1", taskId: "T1", queued: true }] });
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
  test("startup replays whole failures and only a matching successful turn restores each account", async () => {
    const { hub } = kit(T0);
    const log = events(hub);
    const model = "gpt-6.3-astra";
    const error = { class: "invalid_request", message: "out of credits" };
    const thread = { machineId: "devbox", threadId: "writer", summary: "turn" };
    const local = { model };
    const assigned = { model, usageAccount: "openai:hub" };
    log.append({ ...thread, at: isoMs(T0 - 5), type: "thread.failed", data: { ...local, error } });
    log.append({ ...thread, at: isoMs(T0 - 4), type: "thread.failed", data: { ...assigned, error } });
    log.append({ ...thread, at: isoMs(T0 - 3), type: "thread.started", data: assigned });
    log.append({ ...thread, at: isoMs(T0 - 2), type: "thread.completed", data: local });
    log.append({ ...thread, at: isoMs(T0 - 1), type: "thread.completed", data: assigned });
    const meter = usage(hub);
    await meter.serve(AbortSignal.abort());
    expect(meter.outOfCapacity("devbox", "openai:hub", model)).toBeFalse();
    expect(meter.outOfCapacity("devbox", "openai:local", model)).toBeTrue();
    log.append({ ...thread, at: isoMs(T0), type: "thread.started", data: local });
    log.append({ ...thread, at: isoMs(T0 + 1), type: "thread.completed", data: local });
    await meter.drain();
    expect(meter.outOfCapacity("devbox", "openai:local", model)).toBeFalse();
  });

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

  test("indexed startup replay matches full event replay across accounts, model switches, null threads and failures", async () => {
    for (const scenario of ["completed_only", "mixed_markers"] as const) {
      const { hub, clock } = kit();
      const baseMs = clock.now();
      const append = (ev: Omit<NewEvent, "at"> & { offsetMs?: number }) => {
        const { offsetMs = 0, ...rest } = ev;
        events(hub).append({ ...rest, at: isoMs(baseMs + offsetMs) });
      };

      if (scenario === "completed_only") {
        append({ type: "thread.completed", machineId: "devbox", threadId: "t1", summary: "ok", data: { model: "claude-opus-5-5" } });
        append({ type: "thread.completed", machineId: "devbox", summary: "no tid", data: { model: "gpt-6.3-astra" } });
        append({ type: "thread.completed", machineId: "mac", threadId: "t2", summary: "ok", data: { usageAccount: "person-1", model: "claude-opus-5-5" } });
      } else {
        // Thread with thread_accounts override and mid-thread model switch (causes login collision on devbox).
        hub.db.conn
          .query("INSERT INTO thread_accounts (machine_id, thread_id, account) VALUES ('devbox', 't-override', 'acct-a')")
          .run();
        append({ type: "thread.started", machineId: "devbox", threadId: "t-override", summary: "s", data: { model: "claude-opus-5-5" }, offsetMs: 100 });
        append({ type: "thread.started", machineId: "devbox", threadId: "t-override", summary: "s2", data: { model: "gpt-6.3-astra" }, offsetMs: 200 });
        append({ type: "thread.started", machineId: "devbox", threadId: "t-open", summary: "s", data: { model: "claude-opus-5-5" }, offsetMs: 300 });
        // Ordinary 'other' failure must NOT count as a creditsGone marker.
        append({
          type: "thread.failed",
          machineId: "devbox",
          threadId: "t-err",
          summary: "err",
          data: { model: "claude-opus-5-5", error: { class: "other", message: "network reset" } },
          offsetMs: 400,
        });
        append({ type: "thread.completed", machineId: "devbox", summary: "null tid", data: { model: "gpt-6.3-astra" }, offsetMs: 500 });
        // Marker event: creditsGone on mac, then a usage limit on devbox.
        append({
          type: "thread.failed",
          machineId: "mac",
          threadId: "t-cred",
          summary: "credits",
          data: { model: "claude-opus-5-5", error: { class: "other", message: "You're out of usage credits" } },
          offsetMs: 600,
        });
        append({
          type: "thread.usage_limited",
          machineId: "devbox",
          threadId: "t-lim",
          summary: "limited",
          data: {
            model: "claude-opus-5-5",
            error: { class: "usage_limit", message: "Claude usage limit reached." },
            ...limitData(classifyLimit({ errorClass: "usage_limit", at: isoMs(baseMs + 700), resetAt: isoMs(baseMs + HOUR), model: "claude-opus-5-5" })!),
          },
          offsetMs: 700,
        });
      }

      const fast = usage(hub);
      await fast.serve(AbortSignal.abort());

      // Reference replay: feed every event from events.page() into a clean UsageState using the same account map.
      const ref = new UsageState();
      const accountOf = (m: string, tid: string | undefined) => {
        if (!tid) return undefined;
        const row = hub.db.conn
          .query<{ account: string }, [string, string]>("SELECT account FROM thread_accounts WHERE machine_id = ? AND thread_id = ?")
          .get(m, tid);
        return row?.account;
      };
      let cursor = 0;
      while (true) {
        const page = events(hub).page(cursor);
        for (const ev of page.events) {
          const acc = ev.machineId ? accountOf(ev.machineId, ev.threadId) : undefined;
          ref.apply(ev, undefined, acc);
        }
        cursor = page.cursor;
        if (!page.more) break;
      }

      const now = clock.now();
      for (const m of ["devbox", "mac"]) {
        expect(fast.gate(m)).toEqual(ref.gate(m, now));
        const st = await fast.status(m, { login: "unknown" });
        expect(st.breaker.state).toBe(ref.machines.get(m)?.breaker ? "open" : "closed");
        expect(st.parked).toEqual(ref.countsOn(m));
        expect(st.lastEvents).toEqual([...(ref.machines.get(m)?.lastEvents ?? [])]);
        for (const acc of [undefined, "acct-a", "person-1", "openai:local"]) {
          const login = acc ? `${m}\0${acc}` : m;
          expect(fast.outOfCapacity(m, acc, "claude-opus-5-5")).toEqual(ref.outOfCapacity(login, "claude-opus-5-5", now));
          expect(fast.outOfCapacity(m, acc, "gpt-6.3-astra")).toEqual(ref.outOfCapacity(login, "gpt-6.3-astra", now));
        }
      }
    }
  });
});
