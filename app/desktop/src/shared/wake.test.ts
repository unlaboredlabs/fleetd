import { expect, it } from "vitest";
import { rowLine } from "./rowLine";
import { blockedStatus, chatWake, checkModelHold, CONNECT_MODEL_LINE, heldWords, leadRun, leadStart, needsModel, startOf, wakeOf, wakePose, wakeWords, workingLine, type WakeIn } from "./wake";

it("recovers Connect from provider state when a reload lost the send reason and billing also blocks the bot", () => {
  const blocked = "This workspace has no plan or credits";
  const companies = checkModelHold("billing") ? [{ connected: false }] : undefined;
  expect(needsModel(heldWords({ blocked, companies }))).toBe(true);
  expect(needsModel(heldWords({ blocked, companies: [{ connected: false }, { connected: true }] }))).toBe(false);
  expect(needsModel(heldWords({ blocked, companies: [] }))).toBe(false);
});

const BEGAN = Date.parse("2026-12-24T17:42:00.000Z");
const iso = (seconds: number) => new Date(BEGAN + seconds * 1000).toISOString();
/** A new bot's first start whose try failed, the next one `next` seconds after the start began. */
const failedTry = (next: number | undefined, more: { startedAt?: string; freeAt?: string } = { startedAt: iso(0) }) =>
  ({
    kind: "starting",
    text: "Starting its computer",
    step: "computer",
    ...(more.startedAt === undefined ? {} : { startedAt: more.startedAt }),
    failed: { reason: "Its computer couldn’t be reached", ...(next === undefined ? {} : { retryAt: iso(next) }), ...(more.freeAt === undefined ? {} : { freeAt: more.freeAt }) },
  }) as const;
/** What the chat says at the bot, and the list beside its name. */
const said = (activity: ReturnType<typeof failedTry>, at: number) => {
  const wake = wakeOf({ asleep: false, working: true, activity, cold: true, writing: false, asked: BEGAN, waiting: true } satisfies WakeIn);
  return {
    phase: wake?.phase,
    chat: wake === undefined ? undefined : wakeWords(wake, BEGAN + at * 1000)?.words,
    list: rowLine({ leadWorking: leadRun(true, activity) === "working", start: leadStart(true, activity), newest: "Hello" }).text,
  };
};

it("keeps a start going through its first tries, in the chat and the list alike", () => {
  // Ten seconds, half a minute and a minute after the tries that fail at once.
  for (const [at, next] of [[2, 12], [15, 45]] as const) expect(said(failedTry(next), at)).toEqual({ phase: "waking", chat: "Starting…", list: "Starting…" });
  expect(said(failedTry(110), 50)).toEqual({ phase: "waking", chat: "Still starting", list: "Starting…" });
});

it("says a start couldn't, in the chat and the list alike, once its quick tries are used up", () => {
  const over = { phase: "failed", chat: "Couldn’t start. Its computer couldn’t be reached. It tries again by itself in a moment.", list: "Couldn’t start" };
  expect(said(failedTry(240), 185)).toEqual(over);
  // So does one whose hub doesn't say when it began.
  expect(said(failedTry(12, {}), 2)).toEqual(over);
  // No next try: something holds it, which the bot's own status says ("Blocked").
  expect(said(failedTry(undefined), 2)).toMatchObject({ phase: "held", list: "Hello" });
});

it("says at once that a start in line for one of fleetd's computers waits and starts by itself, never that it couldn't", () => {
  const wait = failedTry(12, { startedAt: iso(0), freeAt: iso(3600) });
  const soon = said(wait, 2);
  expect(soon).toMatchObject({ phase: "failed", list: "Waiting for a computer" });
  expect(soon.chat).toMatch(/^Waiting for a computer\. Its computer couldn’t be reached\. It starts by itself once one is free, at \d.* at the earliest\.$/u);
  // The time has passed and others in line went first: no time that is already over.
  expect(said(wait, 3700).chat).toBe("Waiting for a computer. Its computer couldn’t be reached. It starts by itself once one is free.");
  const wake = wakeOf({ asleep: false, working: true, activity: wait, cold: true, writing: false, asked: BEGAN, waiting: true });
  expect(wake && [startOf(wake), wakePose(wake, false)]).toEqual(["held", "idle"]);
});

it("a message held as no model is switched on says so with where to, whichever way it is read", () => {
  const said = "No model is switched on. Switch one on in Settings › AI & models on desktop or web.";
  expect(heldWords({ blocked: said })).toBe(said);
  expect(heldWords({ leadWaiting: `${said} Your message goes in by itself then.` })).toBe(said);
});

it("says for how long the bot has done nothing but think, once that is over a minute", () => {
  const started = 1_000_000;
  const wait = { working: true, waiting: true, asked: started, asleep: false, writing: false, activity: { kind: "thinking" }, activitySince: started } as WakeIn;
  const thinking = chatWake(wait);
  expect(thinking?.phase).toBe("thinking");
  const line = (after: number, doing?: string) => thinking && workingLine(thinking, doing, started + after);
  expect(line(59_000)).toEqual({ words: "Thinking" });
  expect(line(38 * 60_000 + 5_000)).toEqual({ words: "Thinking", count: "38m 05s" });
  // The phone holds the word itself between two steps.
  expect(line(65_000, "Thinking")).toEqual({ words: "Thinking", count: "1m 05s" });
  expect(line(65_000, "Editing `index.html`")).toEqual({ words: "Editing `index.html`" });
});

it("says Blocked in the list for what holds a start, but never for a model still to connect: the chat says that, once", () => {
  const held = (reason: string) => ({ kind: "starting" as const, text: "", failed: { reason } });
  expect(blockedStatus(held("devbox is offline"))).toBe("Blocked");
  expect(blockedStatus(held(CONNECT_MODEL_LINE))).toBeUndefined();
  expect(blockedStatus(undefined)).toBeUndefined();
});

it("says a failed start's whole reason and when it tries again, on the clock, never in seconds", () => {
  const now = Date.parse("2026-12-24T18:22:00Z");
  const failed = { phase: "failed", reason: "this workspace had 25 new computers in the last hour" } as const;
  const said = (more: object) => wakeWords({ ...failed, retryAt: undefined, ...more }, now, "UTC")?.words;
  expect(said({ retryAt: now + 1_103_000 })).toMatch(/^Couldn’t start\. This workspace had 25 new computers in the last hour\. It tries again by itself at (18:40|6:40\sPM)\.$/u);
  expect(said({ retryAt: now + 9_000 })).toBe("Couldn’t start. This workspace had 25 new computers in the last hour. It tries again by itself in a moment.");
  expect(said({})).toBe("Couldn’t start. This workspace had 25 new computers in the last hour.");
});
