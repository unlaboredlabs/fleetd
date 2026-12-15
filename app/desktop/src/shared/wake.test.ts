import { describe, expect, test } from "vitest";
import { accountAtLimit, carriesOnWords, chatWake, heldWords, needsModel, restartNote, waitingFor, endedAt, atWork, wakeOf, wakePose, wakeWords, workingLine, type Wake, type WakeIn } from "./wake";

const T = Date.parse("2026-11-22T10:00:00.000Z");
const iso = (ms: number) => new Date(T + ms).toISOString();
const at = (over: Partial<WakeIn>): WakeIn => ({ asleep: false, working: false, activity: undefined, cold: false, writing: false, ...over });
/** The wait of `over`, which the test expects there to be. */
const some = (over: Partial<WakeIn>): Wake => {
  const w = wakeOf(at(over));
  if (w === undefined) throw new Error("no wait");
  return w;
};

// W852: "all done?" sat beside a dot grid with no sign the bot had started.
describe("the bot in the reply's place on every turn", () => {
  test("the payer wait replaces the idle or stale bot until the held turn runs", () => {
    const payerWait = "Waiting for Bo's Google account: at its limit until Wed 15:55 UTC.";
    const orderWait = "Waiting for Ada's Claude accounts: none is connected.";
    expect(chatWake(at({ orderWait }))).toEqual({ phase: "held", reason: orderWait });
    const held = chatWake(at({ waiting: true, stale: true, payerWait, orderWait, asked: T, endedAt: T + 1 }));
    expect(held && wakeWords(held, T)?.words).toBe(payerWait);
    expect(chatWake(at({ waiting: true, working: true, orderWait }))).toEqual({ phase: "thinking" });
    expect(chatWake(at({ working: true }))).toBeUndefined();
  });

  test("account limits with or without a reset offer AI & models, not the initial Connect step", () => {
    expect(accountAtLimit("Waiting for Bo's Google account: at its limit until Wed 15:55 UTC.")).toBe(true);
    expect(accountAtLimit("Waiting for Ada's Claude accounts: at their limit until Sun 11:00 UTC.")).toBe(true);
    expect(accountAtLimit("Waiting for Bo's ChatGPT sign-ins: all are at their usage limit.")).toBe(true);
    expect(accountAtLimit("Waiting for Ada's Claude accounts: none is connected.")).toBe(false);
    expect(accountAtLimit("Connect a model to start.")).toBe(false);
  });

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

  test("the thinking avatar stays quiet until the hub reports the lead's work", () => {
    const pending = some({ waiting: true, asked: T, endedAt: 0, idleKnown: true });
    const now = T + 26_000;
    expect(wakePose(pending, true)).toBe("thinking");
    expect(wakeWords(pending, now) ?? workingLine(pending, undefined, T, now)).toBeUndefined();
    const active = some({ waiting: true, asked: T, working: true });
    expect(wakeWords(active, now) ?? workingLine(active, undefined, T, now)).toEqual({ words: "Thinking", count: "0:26" });
  });

  test("a start that never comes says so, and what to do, never a wait that goes on or ends without a word", () => {
    const unstarted = some({ waiting: true, asked: T, endedAt: T - 60_000, idleKnown: true, stale: true });
    expect(unstarted).toEqual({ phase: "unstarted" });
    expect(atWork(unstarted)).toBe(false);
    expect(wakePose(unstarted, true)).toBe("idle");
    // F6396: only time has passed, and a start the hub didn't publish looks the same (a cloud lead already at work), so
    // neither the wait nor the stale line claims the lead hasn't started or tells the person to restart regardless.
    expect(wakeWords(unstarted, T)?.words).toBe("No word from the lead on this. If it’s stuck, restart it and send your message again.");
    expect(restartNote({ ok: true })).toBe("Restarting the lead. Send your message again in a moment.");
    expect(restartNote({ ok: false, error: { message: "Only an admin can restart this bot's lead." } })).toBe("Couldn’t restart the lead: Only an admin can restart this bot's lead");
    // A lead with no turn end kept (none yet, or past the log): the hub says the epoch, idle since before it all.
    expect(endedAt("1970-01-01T00:00:00.000Z", undefined)).toBe(0);
    expect(some({ waiting: true, asked: T, endedAt: 0, idleKnown: true, stale: true })).toEqual({ phase: "unstarted" });
    expect(some({ waiting: true, asked: T, endedAt: 0, idleKnown: true })).toEqual({ phase: "received" });
    // A hub that doesn't say when turns end: a turn that ended unseen can't be told from none, so nothing.
    expect(wakeOf(at({ waiting: true, asked: T, stale: true }))).toBeUndefined();
  });

  test("gone once nothing waits and the lead is idle: the reply landed, a quiet turn ended it, or the message is long past", () => {
    expect(wakeOf(at({ waiting: false }))).toBeUndefined();
    expect(wakeOf(at({ waiting: true, stale: true }))).toBeUndefined();
    // A lead at work on a stale ask is still at work on it.
    expect(wakeOf(at({ working: true, waiting: true, stale: true }))).toEqual({ phase: "thinking" });
  });
});

describe("no model connected", () => {
  test("is told from the hub's words, and a lead mid-turn says it carries on once one is connected", () => {
    expect(needsModel("Connect a model to start. Your message goes in by itself once one is connected.")).toBe(true);
    expect(needsModel("No machine is online.")).toBe(false);
    expect(needsModel(undefined)).toBe(false);
    expect(carriesOnWords("Connect a model to start")).toBe("Connect a model to start. The lead carries on once one is connected.");
    expect(carriesOnWords("devbox is offline")).toBe("devbox is offline. The lead carries on when a machine is back.");
  });

  test("a held message read from Status (after a reload) keeps Connect, and other reasons read as one sentence", () => {
    const model = heldWords({ blocked: "Connect a model to start" });
    expect(model).toBe("Connect a model to start.");
    expect(needsModel(model)).toBe(true);
    expect(heldWords({ blocked: "No machine is online" })).toBe("The lead can’t start now: no machine is online.");
    expect(heldWords({ blocked: "GitHub access is missing" })).toBe("The lead can’t start now: GitHub access is missing.");
  });

  test("a send held for a model gives way to work without waiting for the answer", () => {
    const held = heldWords({ leadWaiting: "Connect a model to start. Your message goes in by itself once one is connected." });
    const wake = chatWake(at({ waiting: true, held }));
    expect(wake).toEqual({ phase: "held", reason: "Connect a model to start." });
    expect(wake && wakeWords(wake, T)?.words).toBe("Connect a model to start. Your message will send automatically.");
    expect(chatWake(at({ waiting: true, held, working: true }))).toEqual({ phase: "thinking" });
    expect(chatWake(at({ waiting: true, held: "Waiting for devbox.", working: true }))?.phase).toBe("held");
  });
});
