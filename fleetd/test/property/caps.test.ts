// Caps and queues hold under any arrivals, finishes and cap changes, on a fixed clock:
// - the slot board (hub/slots/board.ts), driven as the hub's Slots does it (`locked`: the time, the change, and the
//   queue evaluated again when the change says it freed room): what a step starts keeps within every cap it counts
//   against (the fleet's, its machine's own slots, a hosted provider's limit, its project's max agents); and once a step
//   ends, nothing queued could start, so a start refused at a cap starts as soon as the cap frees, never on a retry;
// - the Mac's simulator line (node/mac_tool/queue.ts): a simulator is taken only under the Mac's budget, the line is
//   served first come first served with people ahead, and every agent that keeps asking gets one once they free;
// - the machine's build slots (node/build_slots.ts): no more builds hold slots than there are, they start in the order
//   they queued, and each queued build starts once enough slots free.
import { afterAll, describe, expect, test } from "bun:test";
import { closeSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { Board, type Claim, PLACES_FRESH_MS } from "../../src/hub/slots/board.ts";
import type { Limit } from "../../src/shared/sandbox.ts";
import type { ProjectRef } from "../../src/shared/contracts.ts";
import { queueFor, take } from "../../src/node/build_slots.ts";
import { ASK_EVERY, GONE, Queue } from "../../src/node/mac_tool/queue.ts";
import { check, DEEP } from "./fc.ts";

// ---- the slot board ----

const MACHINES = ["m1", "m2"];
const PROJECTS: ProjectRef[] = [
  { machineId: "m1", projectId: "p1" },
  { machineId: "m1", projectId: "p2" },
  { machineId: "m2", projectId: "p3" },
];
const LINUX = ["ours_first", "ours_only", "boat"] as const;
/** Where a heartbeat says a bound thread runs: not at all, on the machine, in a hosted box. */
const AT = [undefined, "local", "boat"] as const;

type Step =
  | { k: "arrive"; project: number; review: boolean; hostable: boolean }
  | { k: "again"; pick: number }
  | { k: "bind"; pick: number }
  | { k: "observe"; pick: number; running: boolean }
  | { k: "release"; pick: number }
  | { k: "fleet"; cap: number }
  | { k: "projectMax"; project: number; max: number | undefined }
  | { k: "machineMax"; m: number; max: number | undefined }
  | { k: "runsAgents"; m: number; on: boolean }
  | { k: "heartbeat"; m: number; cap: number; disk: number | undefined; boat: boolean; at: number[] }
  | { k: "hosted"; max: number | undefined; linux: (typeof LINUX)[number] };

const small = fc.nat(3);
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ k: fc.constant("arrive" as const), project: fc.nat(PROJECTS.length - 1), review: fc.boolean(), hostable: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("again" as const), pick: fc.nat() }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant("bind" as const), pick: fc.nat() }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant("observe" as const), pick: fc.nat(), running: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({ k: fc.constant("release" as const), pick: fc.nat() }) },
  fc.record({ k: fc.constant("fleet" as const), cap: fc.nat(5) }),
  fc.record({ k: fc.constant("projectMax" as const), project: fc.nat(PROJECTS.length - 1), max: fc.option(small, { nil: undefined }) }),
  fc.record({ k: fc.constant("machineMax" as const), m: fc.nat(MACHINES.length - 1), max: fc.option(small, { nil: undefined }) }),
  fc.record({ k: fc.constant("runsAgents" as const), m: fc.nat(MACHINES.length - 1), on: fc.boolean() }),
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constant("heartbeat" as const),
      m: fc.nat(MACHINES.length - 1),
      cap: small,
      disk: fc.option(small, { nil: undefined }),
      boat: fc.boolean(),
      at: fc.array(fc.nat(AT.length - 1), { maxLength: 8 }),
    }),
  },
  fc.record({ k: fc.constant("hosted" as const), max: fc.option(small, { nil: undefined }), linux: fc.constantFrom(...LINUX) }),
);
/** A step and the time before it: often none, sometimes past a start's settling or a machine's last word. */
const timed = fc.tuple(fc.constantFrom(0, 0, 1_000, 60_000, 11 * 60_000, 70 * 60_000), step);

/** The board as the hub's Slots drives it, one step at a time. */
class Driven {
  readonly board = new Board(undefined, [], [], []);
  now = 0;
  /** Where each machine's last heartbeat said its threads run, and when. */
  readonly said = new Map<string, { places: Record<string, string>; at: number }>();
  private n = 0;

  private nth(pick: number, which: (c: Claim) => boolean): Claim | undefined {
    const cs = this.board.claims().filter(which);
    return cs.length === 0 ? undefined : cs[pick % cs.length];
  }

  /** Slots.locked: the time, the change, and the queue again when either freed room. */
  locked(s: Step): Claim | undefined {
    const settled = this.board.tick(this.now);
    const [freed, woken] = this.apply(s);
    if (freed || settled) this.board.evaluate();
    this.board.takeOps();
    return woken;
  }

  /** The change, whether it freed room (as Slots passes it), and the claim a thread's own run took past the caps. */
  private apply(s: Step): [boolean, Claim?] {
    const b = this.board;
    switch (s.k) {
      case "arrive":
        b.acquire(`h${this.n++}`, PROJECTS[s.project]!, s.review ? "review" : "work", s.hostable);
        return [false];
      case "again": {
        const c = this.nth(s.pick, (x) => x.state === "idle");
        if (c) b.acquire(c.holder, c.projectRef, c.priority, c.hostable === true);
        return [false];
      }
      case "bind": {
        const c = this.nth(s.pick, (x) => x.state === "held" && x.threadId === undefined);
        if (c) b.bind(c.holder, c.projectRef.machineId, `t-${c.holder}`);
        return [false];
      }
      case "observe": {
        const c = this.nth(s.pick, (x) => x.threadId !== undefined);
        if (!c) return [false];
        const was = c.state;
        const freed = b.observe(c.projectRef.machineId, c.threadId!, s.running);
        return [freed, s.running && was !== "held" ? c : undefined];
      }
      case "release": {
        const c = this.nth(s.pick, () => true);
        return [c ? b.release(c.holder) : false];
      }
      case "fleet":
        b.setCap(s.cap);
        return [true];
      case "projectMax":
        b.setCap(undefined, { projectRef: PROJECTS[s.project]!, maxAgents: s.max });
        return [true];
      case "machineMax":
        b.setMachine(MACHINES[s.m]!, s.max);
        return [true];
      case "runsAgents":
        b.setRunsAgents(MACHINES[s.m]!, s.on);
        return [true];
      case "heartbeat": {
        const m = MACHINES[s.m]!;
        const threads = b.claims().filter((c) => c.projectRef.machineId === m && c.threadId !== undefined);
        const places: Record<string, string> = {};
        threads.forEach((c, i) => {
          const at = AT[s.at[i] ?? 0];
          if (at !== undefined) places[c.threadId!] = at;
        });
        this.said.set(m, { places, at: this.now });
        return [b.observeMachine(m, m, { cap: s.cap, why: "measured" }, s.disk, s.boat ? ["boat"] : [], places)];
      }
      case "hosted": {
        const limits: Limit[] = s.max === undefined ? [] : [{ provider: "boat", max: s.max }];
        return [this.board.setHosted(limits, s.linux)];
      }
    }
  }
}

/** What the step started: claims held now that weren't, less one a thread's own run took. */
function started(before: Map<string, string>, after: readonly Claim[], woken: Claim | undefined): Claim[] {
  return after.filter((c) => c.state === "held" && before.get(c.holder) !== "held" && c.holder !== woken?.holder);
}

/** Whether the claim's machine said, still freshly, that its thread runs at `place`. */
function liveIn(d: Driven, c: Claim, place: string): boolean {
  const said = d.said.get(c.projectRef.machineId);
  return c.threadId !== undefined && said !== undefined && d.now - said.at <= PLACES_FRESH_MS && said.places[c.threadId] === place;
}

/** The caps each claim a step started counts against, broken. */
function overCaps(d: Driven, starts: Claim[]): string[] {
  const b = d.board;
  const out: string[] = [];
  const held = b.claims().filter((c) => c.state === "held");
  const cap = b.cap();
  if (starts.length > 0 && cap !== undefined && held.length > cap) out.push(`fleet: ${held.length} of ${cap}`);
  const state = b.state();
  for (const c of starts) {
    const m = c.projectRef.machineId;
    const place = b.placeOf(c.holder) ?? "local";
    if (place === "local") {
      const running = state.perMachine.find((r) => r.machineId === m)?.running ?? 0;
      if (running > b.ownCap(m)) out.push(`${m}'s own slots: ${running} of ${b.ownCap(m)}`);
    } else if (!liveIn(d, c, place)) {
      // A run that comes back where its box still lives counts against nothing new: the box counted already.
      const h = b.hostedState().find((x) => x.provider === place);
      if (!h || h.running > h.limit) out.push(`${place}: ${h?.running} of ${h?.limit}`);
    }
    const [running] = b.agents(c.projectRef);
    if (running > b.maxAgentsOf(c.projectRef)) out.push(`${c.projectRef.projectId}'s max agents: ${running} of ${b.maxAgentsOf(c.projectRef)}`);
  }
  return out;
}

/** Runs the steps; the first one after which a cap broke or a queued claim could still start. */
function drive(steps: [number, Step][]): { step: number; what: Step; over: string[]; couldStart: string[] } | undefined {
  const d = new Driven();
  for (const [i, [dt, s]] of steps.entries()) {
    d.now += dt;
    const before = new Map(d.board.claims().map((c) => [c.holder, c.state]));
    const woken = d.locked(s);
    const over = overCaps(d, started(before, d.board.claims(), woken));
    // A fresh look at the queue starts nothing the step left waiting.
    const waiting = new Set(d.board.claims().filter((c) => c.state === "queued").map((c) => c.holder));
    d.board.evaluate();
    d.board.takeOps();
    const couldStart = d.board.claims().filter((c) => waiting.has(c.holder) && c.state === "held").map((c) => c.holder);
    if (over.length > 0 || couldStart.length > 0) return { step: i, what: s, over, couldStart };
  }
  return undefined;
}

describe("the slot board", () => {
  test("what starts keeps within every cap, and nothing queued waits once room frees", () => {
    check(
      fc.property(fc.array(timed, { maxLength: 40 }), (steps) => {
        expect(drive(steps)).toBeUndefined();
      }),
      { runs: 300 },
    );
  });
});

// ---- the Mac's simulator line ----

type Agent = { name: string; person: boolean; arrives: number; holds: number; gone?: boolean };

const agents = fc.array(
  fc.record({ person: fc.boolean(), arrives: fc.nat(60).map((s) => s * 1_000), holds: fc.integer({ min: 1, max: 90_000 }), gone: fc.boolean() }),
  { minLength: 1, maxLength: 8 },
);
/** The Mac's budget over time: [from ms, simulators]. Memory pressure lowers it; lowering takes none back. */
const budgets = fc.array(fc.tuple(fc.nat(300_000), fc.nat(3)), { maxLength: 4 });

/** `mac sim start --wait` for each agent, asking again every ASK_EVERY until it has a simulator, on a fixed clock. A
 * `gone` agent stops asking after its first ask (its command was cut off and not run again). */
function simulate(spec: Omit<Agent, "name">[], budget: [number, number][]) {
  const q = new Queue();
  const all: Agent[] = spec.map((a, i) => ({ ...a, name: `${a.person ? "person" : "agent"}${i}` }));
  const budgetAt = (t: number) => [[0, 1] as [number, number], ...budget].filter(([from]) => from <= t).sort((a, b) => a[0] - b[0]).at(-1)![1];
  const holding = new Map<string, number>(); // agent → until
  const served: { name: string; at: number; joined: number }[] = [];
  const joined = new Map<string, number>();
  const over: string[] = [];
  const END = 2_000_000;
  for (let t = 0; t <= END; t += ASK_EVERY / 5) {
    for (const [a, until] of holding) if (until <= t) holding.delete(a);
    for (const a of all) {
      if (served.some((s) => s.name === a.name) || t < a.arrives) continue;
      // It asks at its arrival, then every ASK_EVERY.
      if ((t - a.arrives) % ASK_EVERY !== 0) continue;
      if (a.gone && t > a.arrives) continue;
      if (!joined.has(a.name)) joined.set(a.name, t);
      const inUse = holding.size;
      const budgetNow = budgetAt(t);
      const turn = q.turn(a.name, true, inUse, budgetNow, t, a.person);
      if (!turn.now) continue;
      if (inUse >= budgetNow) over.push(`${a.name} took one at ${t} with ${inUse} of ${budgetNow} in use`);
      q.leave(a.name);
      holding.set(a.name, t + a.holds);
      served.push({ name: a.name, at: t, joined: joined.get(a.name)! });
    }
  }
  return { all, served, over, budgetAt, END };
}

describe("the Mac's simulator line", () => {
  test("a simulator is taken only under the budget, first come first served, people first, and every asker gets one", () => {
    check(
      fc.property(agents, budgets, (spec, budget) => {
        const { all, served, over, budgetAt, END } = simulate(spec, budget);
        expect(over).toEqual([]);
        // Every agent that keeps asking gets one, once the budget lets any run at all.
        if (budgetAt(END) > 0) expect(all.filter((a) => !a.gone && !served.some((s) => s.name === a.name)).map((a) => a.name)).toEqual([]);
        // In the order they joined, a person ahead of every agent who joined before them and still waits.
        const order = (a: { name: string; joined: number }) => a.joined;
        for (let i = 0; i < served.length; i++)
          for (let j = i + 1; j < served.length; j++) {
            const first = served[i]!;
            const later = served[j]!;
            const laterIsPerson = later.name.startsWith("person");
            const firstIsPerson = first.name.startsWith("person");
            // Someone served later joined earlier: only a person may go ahead of an agent, never the other way round.
            if (order(later) < order(first) && later.at > first.at && !(firstIsPerson && !laterIsPerson)) {
              const lost = all.find((a) => a.name === later.name)!;
              // An agent who joined earlier but was gone meanwhile (left the line) rejoins at the back.
              expect({ first, later, gone: lost.gone }).toEqual({ first, later, gone: true });
            }
          }
      }),
      { runs: 200 },
    );
  });

  test("an agent that stops asking leaves the line after GONE, and what would have been its turn goes to the next", () => {
    const q = new Queue();
    q.ask("a", 0);
    q.ask("b", 0);
    expect(q.turn("b", true, 0, 1, GONE - 1)).toEqual({ now: false, place: 2, full: false });
    expect(q.turn("b", true, 0, 1, GONE)).toEqual({ now: true });
  });
});

// ---- build slots ----

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type BuildStep = { k: "queue"; need: number } | { k: "try"; pick: number } | { k: "finish"; pick: number };
const buildStep: fc.Arbitrary<BuildStep> = fc.oneof(
  fc.record({ k: fc.constant("queue" as const), need: fc.integer({ min: 1, max: 3 }) }),
  { weight: 2, arbitrary: fc.record({ k: fc.constant("try" as const), pick: fc.nat() }) },
  fc.record({ k: fc.constant("finish" as const), pick: fc.nat() }),
);

describe("build slots", () => {
  test("no more builds run than there are slots, in the order they queued, and each starts once slots free", () => {
    check(
      fc.property(fc.integer({ min: 1, max: 3 }), fc.array(buildStep, { maxLength: 30 }), (slots, steps) => {
        const d = mkdtempSync(join(tmpdir(), "slots-"));
        dirs.push(d);
        type Build = { id: number; need: number; place: ReturnType<typeof queueFor>; fds?: number[] };
        const waiting: Build[] = [];
        const running: Build[] = [];
        let n = 0;
        const order: number[] = [];
        try {
          const attempt = (b: Build) => {
            const got = b.place.attempt(slots, b.need);
            if (typeof got === "number") {
              // It waits behind exactly the builds queued before it that still wait.
              expect(got).toBe(waiting.indexOf(b));
              return;
            }
            // Only the head starts, and only with what it needs (all of them when it needs more) free.
            expect(waiting.indexOf(b)).toBe(0);
            expect(got.length).toBe(Math.min(b.need, slots));
            b.place.leave();
            b.fds = got;
            waiting.splice(0, 1);
            running.push(b);
            order.push(b.id);
            const used = running.reduce((s, r) => s + r.fds!.length, 0);
            expect(used).toBeLessThanOrEqual(slots);
          };
          for (const s of steps) {
            if (s.k === "queue") {
              const b: Build = { id: n++, need: s.need, place: queueFor(d) };
              waiting.push(b);
              attempt(b);
            } else if (s.k === "try" && waiting.length > 0) attempt(waiting[s.pick % waiting.length]!);
            else if (s.k === "finish" && running.length > 0) {
              const [b] = running.splice(s.pick % running.length, 1);
              for (const fd of b!.fds!) closeSync(fd);
            }
          }
          // Everything finishes: each build still queued starts at its next try, in order.
          for (const b of running.splice(0)) for (const fd of b.fds!) closeSync(fd);
          while (waiting.length > 0) {
            const head = waiting[0]!;
            attempt(head);
            expect(head.fds).toBeDefined();
            for (const fd of running.splice(0)[0]!.fds!) closeSync(fd);
          }
          expect(order).toEqual([...order].sort((a, b) => a - b));
        } finally {
          for (const b of [...waiting, ...running]) {
            if (b.fds) for (const fd of b.fds) closeSync(fd);
            else b.place.leave();
          }
        }
      }),
      { runs: 100 },
    );
  });
});

// Counterexamples the properties found, kept as plain tests.
describe("caps and queues, counterexamples", () => {
  test("a machine's heartbeat that lets it make a provider's boxes starts what waits for one, though its own slots went down", () => {
    // Its cap was its own slots (unmeasured) plus nothing hosted; now none of its own and one hosted: no more in all, so
    // the heartbeat said nothing freed and the agent waited for some other change.
    const d = new Driven();
    for (const s of [
      { k: "hosted", max: 1, linux: "boat" },
      { k: "arrive", project: 0, review: false, hostable: true },
    ] as Step[])
      d.locked(s);
    expect(d.board.claims()[0]!.state).toBe("queued");
    d.locked({ k: "heartbeat", m: 0, cap: 0, disk: undefined, boat: true, at: [] });
    expect(d.board.claims()[0]!.state).toBe("held");
  });

  test("a heartbeat that raises a machine's own slots as its hosted ones go starts what waits for its own", () => {
    const d = new Driven();
    for (const s of [
      { k: "hosted", max: 1, linux: "ours_first" },
      { k: "heartbeat", m: 0, cap: 0, disk: undefined, boat: true, at: [] },
      { k: "arrive", project: 0, review: false, hostable: false },
    ] as Step[])
      d.locked(s);
    expect(d.board.claims()[0]!.state).toBe("queued");
    d.locked({ k: "heartbeat", m: 0, cap: 1, disk: undefined, boat: false, at: [] });
    expect(d.board.claims()[0]!.state).toBe("held");
  });

  test("a heartbeat that says a thread on the machine's own slot now runs in a box starts what waits for that slot", () => {
    // Its slot freed, but the heartbeat counted only threads its last one named that ended or moved: none.
    const d = new Driven();
    for (const s of [
      { k: "arrive", project: 0, review: false, hostable: false },
      { k: "bind", pick: 0 },
      { k: "heartbeat", m: 0, cap: 1, disk: undefined, boat: false, at: [] },
      { k: "arrive", project: 1, review: false, hostable: false },
    ] as Step[])
      d.locked(s);
    expect(d.board.claims().map((c) => c.state)).toEqual(["held", "queued"]);
    d.locked({ k: "heartbeat", m: 0, cap: 1, disk: undefined, boat: false, at: [2] });
    expect(d.board.claims().map((c) => c.state)).toEqual(["held", "held"]);
  });

  test("builds queued in a burst wait in the order they queued", () => {
    // A ticket's name was the millisecond and the fraction of performance.now(), whose milliseconds don't line up with
    // Date.now()'s: a build queued just after another could sort ahead of it.
    const d = mkdtempSync(join(tmpdir(), "slots-"));
    dirs.push(d);
    const places = Array.from({ length: 200 }, () => queueFor(d));
    try {
      // No slots: each only says how many wait ahead of it.
      const ahead = places.map((p) => p.attempt(0, 1));
      expect(ahead.filter((n, i) => n !== i).length).toBe(0);
    } finally {
      for (const p of places) p.leave();
    }
  });
});

// Nightly only: the same rules on the real clock, so a fixed one hides no timing bug. Builds in a burst, each waiting with
// take()'s own polling, hold no more slots than there are and start in the order they queued.
describe.if(DEEP)("build slots on the real clock", () => {
  test("builds queued in a burst start in order, within the slots", async () => {
    for (let round = 0; round < 5; round++) {
      const d = mkdtempSync(join(tmpdir(), "slots-"));
      dirs.push(d);
      const slots = 1 + (round % 3);
      let inUse = 0;
      let most = 0;
      const startedOrder: number[] = [];
      const builds = Array.from({ length: 12 }, (_, i) =>
        (async () => {
          const fds = await take(d, slots, 1, 2, () => {});
          startedOrder.push(i);
          inUse++;
          most = Math.max(most, inUse);
          await Bun.sleep(1 + ((i * 7) % 5));
          inUse--;
          for (const fd of fds) closeSync(fd);
        })(),
      );
      await Promise.all(builds);
      expect(most).toBeLessThanOrEqual(slots);
      expect(startedOrder.slice(0, slots).sort((a, b) => a - b)).toEqual(Array.from({ length: slots }, (_, i) => i));
      // Past the first slots' worth, each starts after every build queued before it.
      for (let k = 0; k < startedOrder.length; k++) expect(startedOrder.indexOf(k)).toBeLessThanOrEqual(k + slots - 1);
    }
  });
});
