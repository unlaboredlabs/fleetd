import { describe, expect, test, vi } from "vitest";
import { botStateOf } from "./bot";
import type { Activity } from "./contracts";
import {
  askedAt,
  chatWake,
  ColdTurns,
  FOLLOW_UP_MS,
  followUpUntil,
  heldWords,
  leadWaitingFor,
  lineKey,
  replied,
  restartNote,
  RETRY_SAID_MS,
  SLOW_MS,
  startOf,
  START_SLOW_MS,
  tryAgainNote,
  tryAgainNow,
  tryAgainLabel,
  waitingFor,
  endedAt,
  atWork,
  turnClock,
  workingLine,
  wakeOf,
  wakePose,
  wakeShown,
  wakeWords,
  type Wake,
  type WakeIn,
} from "./wake";

const T = Date.parse("2026-11-22T10:00:00.000Z");
const iso = (ms: number) => new Date(T + ms).toISOString();
const starting = (over: Partial<Extract<Activity, { kind: "starting" }>> = {}): Activity => ({ kind: "starting", text: "Starting its computer at boat.dev", ...over });
const at = (over: Partial<WakeIn>): WakeIn => ({ asleep: false, working: false, activity: undefined, cold: false, writing: false, ...over });
/** The wait of `over`, which the test expects there to be. */
const some = (over: Partial<WakeIn>): Wake => {
  const w = wakeOf(at(over));
  if (w === undefined) throw new Error("no wait");
  return w;
};

describe("a cloud bot waking", () => {
  test("asleep before you write, then waking at its computer's steps", () => {
    expect(wakeOf(at({ asleep: true }))).toEqual({ phase: "asleep" });
    expect(wakeOf(at({}))).toBeUndefined();
    const box = some({ working: true, activity: starting({ step: "box", startedAt: iso(0) }) });
    expect(box).toEqual({ phase: "waking", step: "box", since: T });
    expect(wakeWords(box, T + 5_000)).toEqual({ words: "Waking up" });
    expect(wakeWords({ phase: "waking", step: "files", since: T }, T + 12_000)).toEqual({ words: "Getting its files" });
    expect(wakeWords({ phase: "waking", step: "session", since: T }, T + 14_500)).toEqual({ words: "Getting ready" });
    // A hub that names no step: it is waking all the same.
    expect(wakeWords(some({ working: true, activity: starting() }), T)).toEqual({ words: "Waking up" });
  });

  // W836: right after a message, "Still waking up 42m 37s", from a start the hub kept from long before it.
  test("a wake counts from the person's message at the earliest, never from an older start", () => {
    const asked = askedAt([
      { author: "human", createdAt: iso(-60_000) },
      { author: "lead", createdAt: iso(-50_000) },
      { author: "human", createdAt: iso(42 * 60_000) },
    ]);
    expect(asked).toBe(T + 42 * 60_000);
    const w = some({ working: true, activity: starting({ step: "box", startedAt: iso(0) }), asked });
    expect(w).toEqual({ phase: "waking", step: "box", since: T + 42 * 60_000 });
    expect(wakeWords(w, T + 42 * 60_000 + 5_000)).toEqual({ words: "Waking up" });
    // A start that began after the message counts from its own start.
    expect(some({ working: true, activity: starting({ startedAt: iso(5_000) }), asked: T })).toMatchObject({ since: T + 5_000 });
    expect(askedAt([{ author: "lead", createdAt: iso(0) }])).toBeUndefined();
    expect(askedAt(undefined)).toBeUndefined();
  });

  test("past 30 s it says it is still waking up, with the time so far, never an estimate", () => {
    const w: Wake = { phase: "waking", step: "box", since: T };
    expect(wakeWords(w, T + SLOW_MS - 1)).toEqual({ words: "Waking up" });
    expect(wakeWords(w, T + 33_400)).toEqual({ words: "Still waking up", count: "33s" });
    expect(wakeWords(w, T + 65_000)).toEqual({ words: "Still waking up", count: "1m 05s" });
  });

  test("a failed try says one plain reason, and Try again counts down to its own retry", () => {
    const w = some({ working: true, activity: starting({ step: "box", failed: { reason: "no computer was free", retryAt: iso(10_000) } }) });
    expect(w).toEqual({ phase: "failed", reason: "no computer was free", retryAt: T + 10_000 });
    expect(wakeWords(w, T)).toEqual({ words: "Couldn’t wake up. No computer was free." });
    if (w.phase !== "failed") throw new Error("not failed");
    expect(tryAgainLabel(w, T + 1_200)).toBe("Try again · 9s");
    expect(tryAgainLabel(w, T + 10_000)).toBe("Try again");
  });

  test("a start the team's billing holds is held, with no Try again: it goes on by itself once that is settled", () => {
    // The cloud's held start has no retry of its own (fleetd-cloud src/hosted/start.ts).
    const w = some({ working: true, waiting: true, activity: starting({ step: "box", failed: { reason: "This workspace reached its spend cap" } }) });
    expect(w).toEqual({ phase: "held", reason: "The lead can’t start now: this workspace reached its spend cap.", start: true });
    expect(wakeWords(w, T)).toEqual({ words: "The lead can’t start now: this workspace reached its spend cap." });
    expect(wakePose(w, true)).toBe("idle");
    expect(atWork(w)).toBe(false);
    // The bot rests, as the row shows it, never at work while nothing runs: the lead still "works" on its start.
    expect(startOf(w)).toBe("held");
    expect(botStateOf({ needs: false, blocked: false, running: 0, doing: "Starting its computer", done: false, start: startOf(w) })).toBe("idle");
    // The cloud's other reasons that wait on billing or on ops, each said plainly.
    expect(some({ working: true, activity: starting({ failed: { reason: "This workspace's credits are used up" } }) })).toMatchObject({ reason: "The lead can’t start now: this workspace's credits are used up." });
    expect(some({ working: true, activity: starting({ failed: { reason: "fleetd paused new computers" } }) })).toMatchObject({ reason: "The lead can’t start now: fleetd paused new computers." });
    // A message the hub holds is no held start: the bot shows what its lead does.
    expect(startOf(some({ waiting: true, held: "devbox is offline." }))).toBeUndefined();
  });

  test("after the start, it stays in the reply's place through the thinking, the first words and the rest of the turn", () => {
    expect(wakeOf(at({ working: true, cold: true, activity: { kind: "thinking" } }))).toEqual({ phase: "thinking" });
    expect(wakeOf(at({ working: true, cold: true, activity: { kind: "read", path: "a.ts" } }))).toEqual({ phase: "working" });
    expect(wakeOf(at({ working: true, cold: true, writing: true }))).toEqual({ phase: "writing" });
    // A turn of an awake bot, with nothing of yours waiting (an agent's news, an automation): the bot at work all the same.
    expect(wakeOf(at({ working: true, activity: { kind: "thinking" } }))).toEqual({ phase: "thinking" });
    // A reply streaming has the bot in its place, never anonymous dots.
    expect(wakeOf(at({ writing: true }))).toEqual({ phase: "writing" });
    expect(wakeShown({ phase: "asleep" })).toBe(false);
    expect(wakeShown({ phase: "writing" })).toBe(true);
  });

  test("the bot arrives asleep, stirs, opens its eyes for its files, then takes the lead's looks", () => {
    const box: Wake = { phase: "waking", step: "box", since: T };
    expect(wakePose(box, false)).toBe("asleep");
    expect(wakePose(box, true)).toBe("waking");
    expect(wakePose({ phase: "waking", step: "files", since: T }, true)).toBe("idle");
    expect(wakePose({ phase: "thinking" }, true)).toBe("thinking");
    expect(wakePose({ phase: "writing" }, true)).toBe("working");
    expect(wakePose({ phase: "failed", reason: "x", retryAt: undefined }, true)).toBe("error");
  });

  test("a turn is cold from its start until its lead stops", () => {
    const cold = new ColdTurns();
    expect(cold.see("a", true, { kind: "thinking" })).toBe(false);
    expect(cold.see("a", false, undefined)).toBe(false);
    expect(cold.see("a", true, starting())).toBe(true);
    expect(cold.see("a", true, { kind: "writing" })).toBe(true);
    expect(cold.see("b", true, { kind: "thinking" })).toBe(false);
    expect(cold.see("a", false, undefined)).toBe(false);
    expect(cold.see("a", true, { kind: "thinking" })).toBe(false);
  });

  test("a turn stops being cold once its reply lands, though its lead works on", () => {
    const cold = new ColdTurns();
    expect(cold.see("a", true, starting())).toBe(true);
    expect(cold.see("a", true, { kind: "writing" }, false)).toBe(true);
    // The reply is whole; the lead reads a file and briefs an agent after it.
    expect(cold.see("a", true, { kind: "read", path: "a.ts" }, true)).toBe(false);
    expect(cold.see("a", true, { kind: "tool", name: "brief", server: "fleetd" }, false)).toBe(false);
    // The bot stays after the reply, at work, for the rest of the turn.
    expect(wakeOf(at({ working: true, cold: false, activity: { kind: "read", path: "a.ts" } }))).toEqual({ phase: "working" });
    // A start, even after a reply, makes it cold again.
    expect(cold.see("a", true, starting(), true)).toBe(true);
  });

  test("Try again that starts nothing says why: the hub's word, nothing waiting, or why the call failed", async () => {
    expect(tryAgainNote({ ok: true, output: { started: true } })).toBeUndefined();
    expect(tryAgainNote({ ok: true, output: { started: false } })).toBe("Nothing to retry");
    expect(tryAgainNote({ ok: true, output: { started: false, next: "Your workspace is out of credits. It goes on by itself once that is done." } })).toBe(
      "Your workspace is out of credits. It goes on by itself once that is done.",
    );
    expect(tryAgainNote({ ok: false, error: { message: "The workspace didn't answer in time." } })).toBe("Couldn’t try again: The workspace didn't answer in time");
    // A call that throws rather than answers says why too.
    expect(await tryAgainNow(() => Promise.reject(new Error("offline")))).toBe("Couldn’t try again: offline");
    expect(await tryAgainNow(() => Promise.resolve({ ok: true, output: { started: true } }))).toBeUndefined();
  });

  test("a reply has landed when the chat's newest message is the lead's, whole", () => {
    expect(replied(undefined)).toBe(false);
    expect(replied([{ author: "human", state: "final" }])).toBe(false);
    expect(replied([{ author: "human", state: "final" }, { author: "lead", state: "streaming" }])).toBe(false);
    expect(replied([{ author: "human", state: "final" }, { author: "lead", state: "final" }])).toBe(true);
  });

  test("a bot sleeps with its computer and wakes while it starts, in every list", () => {
    const none = { needs: false, blocked: false, running: 0, doing: undefined, done: false };
    expect(botStateOf({ ...none, asleep: true })).toBe("asleep");
    expect(botStateOf({ ...none, asleep: true, done: true })).toBe("done");
    expect(botStateOf({ ...none, asleep: true, needs: true })).toBe("needs");
    expect(botStateOf({ ...none, start: "waking", doing: "Starting its computer" })).toBe("waking");
    expect(botStateOf({ ...none, start: "failed", doing: "Starting its computer" })).toBe("error");
  });
});

// S9: the machine went offline mid-turn, and the bot's typing dots kept moving for two minutes beside "thinking".
describe("a bot whose machine is offline", () => {
  test("mid-turn, says so and that the lead carries on, no dots; with nothing running, that it can't start", () => {
    const working = some({ working: true, cold: true, waiting: true, asked: T, activity: { kind: "thinking" }, offline: true });
    expect(working).toEqual({ phase: "held", reason: "Its machine is offline. The lead carries on when it’s back." });
    expect(atWork(working)).toBe(false);
    // Status's reason, when it has one, said the lead's way: never "can't start" for a lead that had started.
    const blocked = { blocked: heldWords({ blocked: "factory-a is offline" }), blockedWhy: "factory-a is offline" };
    expect(some({ working: true, cold: true, waiting: true, asked: T, offline: true, ...blocked })).toEqual({ phase: "held", reason: "factory-a is offline. The lead carries on when it’s back." });
    // Nothing running yet: it can't start.
    expect(some({ waiting: true, asked: T, offline: true, ...blocked })).toEqual({ phase: "held", reason: "The lead can’t start now: factory-a is offline." });
    expect(some({ waiting: true, asked: T, offline: true })).toEqual({ phase: "held", reason: "Machine offline." });
    // Back online: the lead's own state again.
    expect(some({ working: true, cold: true, waiting: true, asked: T, activity: { kind: "thinking" } })).toEqual({ phase: "thinking" });
    // Asleep: asleep. At work on a turn of its own: the same plain line, never a step that keeps counting (W949).
    expect(wakeOf(at({ asleep: true, offline: true }))).toEqual({ phase: "asleep" });
    expect(wakeOf(at({ working: true, offline: true }))).toEqual({ phase: "held", reason: "Its machine is offline. The lead carries on when it’s back." });
  });
});

// W852: "all done?" sat beside a dot grid with no sign the bot had started.
describe("the bot in the reply's place on every turn", () => {
  const human = (ms: number) => ({ author: "human", state: "final", createdAt: iso(ms) });
  const lead = (ms: number, state = "final") => ({ author: "lead", state, createdAt: iso(ms) });

  test("from the send, before the hub has it, until the lead's whole reply", () => {
    expect(waitingFor([lead(0)], true)).toBe(true);
    expect(waitingFor([lead(0), human(1_000)], false)).toBe(true);
    // An agent's message to the lead answers nothing; the lead's reply streaming is still on its way.
    expect(waitingFor([human(1_000), { author: "agent", state: "final", createdAt: iso(2_000) }], false)).toBe(true);
    expect(waitingFor([human(1_000), lead(2_000, "streaming")], false)).toBe(true);
    expect(waitingFor([human(1_000), lead(2_000)], false)).toBe(false);
    expect(waitingFor([], false)).toBe(false);
    expect(waitingFor(undefined, false)).toBe(false);
  });

  // W868 (F1486): "what model are you", then "The lead restarted on neon." while its computer started, and the bot
  // was gone from under the message for the 40 s until the reply.
  test("a line of fleetd's own after the message answers nothing: the bot stays through a restart until the reply", () => {
    const restarted = { author: "system", state: "final", createdAt: iso(2_000) };
    const chat = [lead(0), human(1_000), restarted];
    expect(waitingFor(chat, false)).toBe(true);
    expect(replied(chat)).toBe(false);
    const asked = T + 1_000;
    // Its computer starts on it, its new session starts, its lead works on it: the bot is there each time.
    expect(some({ asleep: true, waiting: waitingFor(chat, false), asked, endedAt: T, idleKnown: true })).toEqual({ phase: "waking", step: undefined, since: asked });
    expect(some({ waiting: waitingFor(chat, false), asked, endedAt: T, idleKnown: true })).toEqual({ phase: "received", since: asked });
    expect(some({ working: true, waiting: waitingFor(chat, false), asked, activity: { kind: "thinking" } })).toEqual({ phase: "thinking" });
    // Another line of fleetd's own as it starts (a server not loaded) changes nothing; the lead's whole reply ends it.
    const replyIn = [...chat, { author: "system", state: "final", createdAt: iso(3_000) }, lead(4_000)];
    expect(waitingFor(replyIn, false)).toBe(false);
    expect(replied([...replyIn, { author: "system", state: "final", createdAt: iso(5_000) }])).toBe(true);
    // A turn that ended on it without a reply (a quiet one, a stop) ends it, its line or none.
    expect(wakeOf(at({ waiting: waitingFor(chat, false), asked, endedAt: T + 3_000, idleKnown: true }))).toBeUndefined();
  });

  // The review of #2131: a quiet turn that ended while the app was away must not leave the bot waiting.
  test("idle after a turn that ended since the message (a quiet one, by the hub's leadIdleAt): gone, though no stop was seen", () => {
    const asked = T + 1_000;
    expect(endedAt(iso(5_000), undefined)).toBe(T + 5_000);
    expect(endedAt(undefined, T + 3_000)).toBe(T + 3_000);
    expect(endedAt(iso(5_000), T + 7_000)).toBe(T + 7_000);
    expect(endedAt(undefined, undefined)).toBeUndefined();
    expect(wakeOf(at({ waiting: true, asked, endedAt: T + 5_000, idleKnown: true }))).toBeUndefined();
    expect(wakeOf(at({ waiting: true, asked, endedAt: T + 5_000, idleKnown: true, stale: true }))).toBeUndefined();
    // A turn that ended before it doesn't count: the lead hasn't started on it.
    expect(some({ waiting: true, asked, endedAt: T, idleKnown: true })).toEqual({ phase: "received", since: asked });
    // A stale reason from chat_send is over too once a turn had it.
    expect(wakeOf(at({ waiting: true, asked, endedAt: T + 5_000, held: "devbox is offline." }))).toBeUndefined();
  });

  test("the hub's follow-up turn on it, after a quiet one, has the bot at work again", () => {
    const asked = T + 1_000;
    expect(some({ working: true, waiting: true, asked, endedAt: T + 5_000, idleKnown: true, activity: { kind: "thinking" } })).toEqual({ phase: "thinking" });
  });

  test("a start that never comes says so, and what to do, never a wait that goes on or ends without a word", () => {
    const unstarted = some({ waiting: true, asked: T, endedAt: T - 60_000, idleKnown: true, stale: true });
    expect(unstarted).toEqual({ phase: "unstarted" });
    expect(atWork(unstarted)).toBe(false);
    expect(wakePose(unstarted, true)).toBe("idle");
    expect(wakeWords(unstarted, T)?.words).toBe("The lead didn’t start on this. Restart it, then send your message again.");
    expect(restartNote({ ok: true })).toBe("Restarting the lead. Send your message again in a moment.");
    expect(restartNote({ ok: false, error: { message: "Only an admin can restart this bot's lead." } })).toBe("Couldn’t restart the lead: Only an admin can restart this bot's lead");
    // A lead with no turn end kept (none yet, or past the log): the hub says the epoch, idle since before it all.
    expect(endedAt("1970-01-01T00:00:00.000Z", undefined)).toBe(0);
    expect(some({ waiting: true, asked: T, endedAt: 0, idleKnown: true, stale: true })).toEqual({ phase: "unstarted" });
    expect(some({ waiting: true, asked: T, endedAt: 0, idleKnown: true })).toEqual({ phase: "received", since: T });
    // A hub that doesn't say when turns end: a turn that ended unseen can't be told from none, so nothing.
    expect(wakeOf(at({ waiting: true, asked: T, stale: true }))).toBeUndefined();
  });

  test("received at once, then the lead's step and time beside the bot as it thinks and works, never dots", () => {
    const received = some({ waiting: true, asked: T });
    expect(received).toEqual({ phase: "received", since: T });
    expect(wakeShown(received)).toBe(true);
    expect(atWork(received)).toBe(false);
    expect(wakePose(received, true)).toBe("thinking");
    expect(wakeWords(received, T + 3_000)).toBeUndefined();
    expect(wakeWords(received, T + START_SLOW_MS + 2_000)).toEqual({ words: "Waiting for the lead to start", count: "12s" });
    // Sent just now, its own time not back yet.
    expect(some({ waiting: true })).toEqual({ phase: "received", since: undefined });
    // A turn of an awake bot answering you: the bot thinks, then works, its step and the time so far beside it.
    const thinking = some({ working: true, waiting: true, activity: { kind: "thinking" } });
    expect(thinking).toEqual({ phase: "thinking" });
    expect(atWork(thinking)).toBe(true);
    expect(wakeWords(thinking, T)).toBeUndefined();
    expect(workingLine(thinking, undefined, T, T + 4_000)).toEqual({ words: "Thinking", count: "0:04" });
    const working = some({ working: true, waiting: true, activity: { kind: "edit", path: "a.ts" } });
    expect(workingLine(working, "Editing a.ts", T, T + 42_000)).toEqual({ words: "Editing a.ts", count: "0:42" });
    expect(workingLine(working, undefined, undefined, T)).toEqual({ words: "Working" });
    const writing = some({ working: true, waiting: true, writing: true });
    expect(writing).toEqual({ phase: "writing" });
    expect(workingLine(writing, "Editing a.ts", T, T + 190_000)).toEqual({ words: "Writing", count: "3:10" });
    // A long reply on its way says how far it is (decision J).
    const long = some({ working: true, waiting: true, activity: { kind: "writing", words: 1240 } });
    expect(long).toEqual({ phase: "writing", words: 1240 });
    expect(workingLine(long, undefined, T, T + 12_000)).toEqual({ words: "Writing… 1,240 words", count: "0:12" });
    expect(workingLine({ phase: "writing", words: 1 }, undefined, undefined, T)).toEqual({ words: "Writing… 1 word" });
    // Anything else is wakeWords' to say.
    expect(atWork(received)).toBe(false);
    expect(workingLine(received, undefined, T, T)).toBeUndefined();
    expect(turnClock(3_725_000)).toBe("1:02:05");
  });

  test("gone once nothing waits and the lead is idle: the reply landed, a quiet turn ended it, or the message is long past", () => {
    expect(wakeOf(at({ waiting: false }))).toBeUndefined();
    expect(wakeOf(at({ waiting: true, stale: true }))).toBeUndefined();
    // A lead at work on a stale ask is still at work on it.
    expect(wakeOf(at({ working: true, waiting: true, stale: true }))).toEqual({ phase: "thinking" });
  });

  test("a bot asleep stirs at once on your message, before the hub's first step", () => {
    const w = some({ asleep: true, waiting: true, asked: T });
    expect(w).toEqual({ phase: "waking", step: undefined, since: T });
    expect(wakeWords(w, T + 1_000)).toEqual({ words: "Waking up" });
  });

  test("what holds the lead up says why in one plain line, in place of its step", () => {
    expect(heldWords({ leadWaiting: "factory-a is offline: its node isn't connected. It goes in when factory-a is back. Repair it in Settings › Machines." })).toBe(
      "factory-a is offline: its node isn't connected.",
    );
    expect(heldWords({ blocked: "usage limit reached on devbox until 15:00" })).toBe("The lead can’t start now: usage limit reached on devbox until 15:00.");
    expect(heldWords({ blocked: "" })).toBe("The lead can’t start now.");
    expect(heldWords({})).toBeUndefined();
    // A message its machine may already have, a day on, waits for the machine, whatever chat_send said then.
    expect(heldWords({ leadWaiting: leadWaitingFor({ waitingOn: "factory-a" }, "factory-a is offline.") })).toBe("Waiting for factory-a to come back online.");
    expect(leadWaitingFor({}, "factory-a is offline.")).toBe("factory-a is offline.");
    expect(leadWaitingFor({}, undefined)).toBeUndefined();
    const held = some({ waiting: true, blocked: "The lead can’t start now: devbox is offline." });
    expect(held).toEqual({ phase: "held", reason: "The lead can’t start now: devbox is offline." });
    expect(atWork(held)).toBe(false);
    expect(wakePose(held, true)).toBe("idle");
    expect(wakeWords(held, T)).toEqual({ words: "The lead can’t start now: devbox is offline." });
    // Even long past: it still holds.
    expect(some({ waiting: true, stale: true, blocked: "x" })).toEqual({ phase: "held", reason: "x" });
    // A lead at work is at work, whatever the status said a moment ago.
    expect(some({ working: true, waiting: true, blocked: "x" })).toEqual({ phase: "thinking" });
    // But the hub's word that your message never reached it wins: whatever the lead works on, it isn't that.
    expect(some({ working: true, waiting: true, held: "devbox is offline." })).toEqual({ phase: "held", reason: "devbox is offline." });
  });
});

// W791 (F1520): Claude overloaded mid-turn, and the bot in the reply's place showed typing dots alone for minutes.
describe("Claude not serving the lead's turn", () => {
  const retrying = (reason: string): Activity => ({ kind: "retrying", attempt: 4, of: 10, reason });
  const asked = T;

  test("past 20 s of retries, one plain line beside the bot, by why; gone once Claude answers", () => {
    const w = some({ working: true, waiting: true, asked, activity: retrying("overloaded"), activitySince: T + 1_000 });
    expect(w).toEqual({ phase: "working", retry: { reason: "overloaded", since: T + 1_000 } });
    // A blip says nothing of its own: the row's step and time.
    expect(wakeWords(w, T + 1_000 + RETRY_SAID_MS - 1)).toBeUndefined();
    expect(atWork(w)).toBe(true);
    expect(wakeWords(w, T + 1_000 + RETRY_SAID_MS)).toEqual({ words: "Claude is overloaded, retrying…" });
    expect(wakeWords(some({ working: true, waiting: true, asked, activity: retrying("429"), activitySince: T }), T + 60_000)?.words).toBe("Claude is busy (rate-limited), retrying…");
    expect(wakeWords(some({ working: true, waiting: true, asked, activity: retrying("500"), activitySince: T }), T + 60_000)?.words).toBe("Claude isn’t answering, retrying…");
    // Claude answers: the lead writes, and the line goes with the retries.
    expect(some({ working: true, waiting: true, asked, activity: { kind: "writing" }, activitySince: T + 70_000 })).toEqual({ phase: "writing" });
    expect(wakeWords(some({ working: true, waiting: true, asked, activity: { kind: "thinking" }, activitySince: T }), T + 60_000)).toBeUndefined();
  });

  // B1 of the Nov 26 sweep (F1763): "Claude is overloaded, retrying…" for 17 minutes, never saying when.
  test("while the node waits to try again, the line says when, in the person's time; never a time already past", () => {
    const activity: Activity = { kind: "retrying", attempt: 2, of: 30, reason: "overloaded", retryAt: iso(64_000) };
    const w = some({ working: true, waiting: true, asked, activity, activitySince: T + 1_000 });
    expect(w).toEqual({ phase: "working", retry: { reason: "overloaded", since: T + 1_000, at: T + 64_000 } });
    expect(wakeWords(w, T + 30_000, "UTC")).toEqual({ words: "Claude is overloaded, retrying at 10:01" });
    expect(wakeWords(w, T + 30_000, "Europe/Berlin")).toEqual({ words: "Claude is overloaded, retrying at 11:01" });
    // The try is on its way: no time behind the clock.
    expect(wakeWords(w, T + 64_000, "UTC")).toEqual({ words: "Claude is overloaded, retrying…" });
  });

  // The Nov 27 re-check: "retrying at 15:41" beside "3:39 PM" in the same chat.
  test("says when in the chat's own clock: 12-hour in a 12-hour locale", async () => {
    const Real = Intl.DateTimeFormat;
    vi.stubGlobal("Intl", { ...Intl, DateTimeFormat: class extends Real {
      constructor(locales?: string | string[], options?: Intl.DateTimeFormatOptions) {
        super(locales ?? "en-US", options);
      }
    } });
    vi.resetModules();
    try {
      const fresh = await import("./wake");
      const activity: Activity = { kind: "retrying", attempt: 2, of: 30, reason: "overloaded", retryAt: iso(64_000) };
      const w = some({ working: true, waiting: true, asked, activity, activitySince: T + 1_000 });
      expect(fresh.wakeWords(w, T + 30_000, "UTC")).toEqual({ words: "Claude is overloaded, retrying at 10:01 AM" });
      expect((await import("./startsAgain")).startsAgain(T + 64_000, "UTC")).toBe("; they start again at 10:01 AM");
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  // The second quality sweep: a turn parked at a usage limit read "Thinking 0:53" for the whole wait. The workspace
  // now gives the parked lane its limit and next try as a retry (app_ws/live/lanes.ts parkedActivity).
  test("a turn parked at a usage limit says so, and when it tries again", () => {
    const parked = (reason: string, at?: number): Activity => ({ kind: "retrying", attempt: 1, of: 1, reason, ...(at === undefined ? {} : { retryAt: iso(at) }) });
    const w = (a: Activity) => some({ working: true, waiting: true, asked, activity: a, activitySince: T });
    expect(wakeWords(w(parked("usage_limit", 3_600_000)), T + 60_000, "UTC")).toEqual({ words: "Claude’s usage limit is reached, retrying at 11:00" });
    expect(wakeWords(w(parked("rate_limit", 120_000)), T + 60_000, "UTC")).toEqual({ words: "Claude is busy (rate-limited), retrying at 10:02" });
    expect(wakeWords(w(parked("pool_exhausted")), T + 60_000, "UTC")).toEqual({ words: "Claude’s usage is used up; the lead carries on once there’s more" });
  });

  test("a hub that doesn’t say since when: the row’s step and time, as before", () => {
    const w = some({ working: true, waiting: true, asked, activity: retrying("overloaded") });
    expect(w).toEqual({ phase: "working" });
    expect(wakeWords(w, T + 600_000)).toBeUndefined();
  });
});

// W791 (T5736): fleetd's computers out of today's starts read "Couldn't wake up. No computer was free.", as if busy.
describe("a start fleetd's computers refused for their own account's limit", () => {
  test("says they can't start more and when they start again, in the person's time, keeping fleetd's lower case", () => {
    const failed = { reason: "fleetd's computers can't start more right now", retryAt: iso(300_000), freeAt: "2026-11-24T11:18:00.000Z" };
    const w = some({ working: true, activity: starting({ step: "box", startedAt: iso(0), failed }) });
    expect(w).toEqual({ phase: "failed", reason: failed.reason, retryAt: T + 300_000, freeAt: Date.parse(failed.freeAt) });
    expect(wakeWords(w, T, "Europe/Paris")?.words).toBe("Couldn’t wake up. fleetd's computers can't start more right now; they start again at 12:18.");
    // One that doesn't say when: as before.
    expect(wakeWords({ phase: "failed", reason: "No computer was free", retryAt: undefined }, T)?.words).toBe("Couldn’t wake up. No computer was free.");
  });
});

// "The lead in the chat appears and disappears really fast": most of its turns are its own (an agent's news, an
// automation) and end quietly. The chat draws the bot only while your message waits on a reply.
describe("the bot in the chat, only while your message waits", () => {
  test("the lead's own turns show none, though the bot in lists says them", () => {
    expect(chatWake(at({ working: true, activity: { kind: "thinking" } }))).toBeUndefined();
    expect(chatWake(at({ working: true, activity: { kind: "read", path: "a.ts" } }))).toBeUndefined();
    expect(wakeOf(at({ working: true, activity: { kind: "thinking" } }))).toEqual({ phase: "thinking" });
    // A cloud bot asleep, waking on its own: nothing in the chat either.
    expect(chatWake(at({ asleep: true }))).toBeUndefined();
  });

  test("your message waiting shows it, whatever the lead does, until a turn ends on it", () => {
    const asked = T + 1_000;
    expect(chatWake(at({ waiting: true, asked, working: true, activity: { kind: "thinking" } }))).toEqual({ phase: "thinking" });
    expect(chatWake(at({ waiting: true, asked, working: true, activity: { kind: "writing", words: 40 } }))).toEqual({ phase: "writing", words: 40 });
    expect(chatWake(at({ waiting: true, asked, endedAt: T, idleKnown: true }))).toEqual({ phase: "received", since: asked });
    expect(chatWake(at({ waiting: true, asked, endedAt: T + 3_000, idleKnown: true }))).toBeUndefined();
  });

  test("through a quiet turn on it, while the hub's ask again is due, the bot thinks on", () => {
    const asked = T + 1_000;
    expect(chatWake(at({ waiting: true, asked, endedAt: T + 3_000, idleKnown: true, followUp: true }))).toEqual({ phase: "thinking" });
    expect(chatWake(at({ waiting: true, asked, endedAt: T + 3_000, idleKnown: true, followUp: false }))).toBeUndefined();
  });

  test("the hub's ask again is due FOLLOW_UP_MS after a quiet end on your message, until a line of its ends the wait", () => {
    const asked = T + 1_000;
    const human = { author: "human" };
    expect(followUpUntil([human], asked, T + 3_000)).toBe(T + 3_000 + FOLLOW_UP_MS);
    // No turn ended since your message: nothing is asked again.
    expect(followUpUntil([human], asked, T)).toBeUndefined();
    expect(followUpUntil([human], asked, undefined)).toBeUndefined();
    // The hub's "ended without replying" line after it, or your Stop's: the wait is over.
    expect(followUpUntil([human, { author: "system", endsWait: true }], asked, T + 3_000)).toBeUndefined();
    // Its other lines ("Remembered: …" in that turn) don't stop the hub asking again, so they don't end it.
    expect(followUpUntil([human, { author: "system" }], asked, T + 3_000)).toBe(T + 3_000 + FOLLOW_UP_MS);
    // A line that ended an earlier wait, from before your message, doesn't count.
    expect(followUpUntil([{ author: "system", endsWait: true }, human], asked, T + 3_000)).toBe(T + 3_000 + FOLLOW_UP_MS);
  });

  test("the line swaps for each step, never for each word written", () => {
    expect(lineKey({ phase: "writing", words: 5 }, "Writing… 5 words")).toBe(lineKey({ phase: "writing", words: 6 }, "Writing… 6 words"));
    expect(lineKey({ phase: "working" }, "Reading a.ts")).not.toBe(lineKey({ phase: "working" }, "Editing a.ts"));
  });
});
