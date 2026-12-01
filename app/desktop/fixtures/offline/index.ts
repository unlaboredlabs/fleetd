// Offline (proposal item 7): an earlier launch's disk cache (src/renderer/src/data/cache.ts) holds the project list
// and storefront's chat, with one message written after the link dropped, waiting to go.
// - offline-held: the saved hub doesn't answer. The app shows the cache marked offline as of its time, and the
//   banner has Retry now. QA types another message offline, which joins the queue, and presses Retry now, which
//   starts an attempt that keeps running (qa/registry.ts).
// - offline-reread: the hub answers again, but storefront's chat hasn't been read on this connection yet: it stays
//   marked as last known, never as current.
// - offline-reread-failed: that read failed, so the chat says why, with Retry.
// - offline-waking: the computer woke and the link that was live is being dialled again (main/hub/client.ts woke()),
//   its first attempts not answered yet: for the first seconds nothing says so, and the chat is shown as it was.
// - offline-waking-long: the same a minute on: the banner says so, as of the wake, without sending the person to check
//   the hub's address or update it (a hub this app was just connected to); the composer's line says Stop waits.
import { firstProject, setChatState } from "../kit/chat.ts";
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { at } from "../kit/ids.ts";
import { isObject, type JsonObject } from "../kit/json.ts";
import { arr, obj } from "../kit/stress.ts";
import { explainAbandon } from "../../src/main/hub/explain.ts";
import { heldCache } from "./held.ts";
import { OFFLINE_SENDS } from "./sends.ts";

/** When the reconnect's snapshot lands: after the window has shown the cache, as when the hub comes back later. */
const BACK_MS = 1200;

/**
 * Back online: the snapshot (and the base's events and live frames after it) arrive BACK_MS after the window
 * subscribed, so the cache is on screen first, as the held chat of a reconnect; storefront's newest page then waits
 * on `history`.
 */
const reread = (base: Fixture, name: string, note: string, history: (f: Fixture, input: JsonObject) => void): Fixture => {
  const f = Fixture.from(base, name, note);
  const hub = f.state.phase === "live" ? f.state.hub : "";
  f.cache = heldCache(f, hub);
  const input = { projectRef: { ...firstProject(f) } };
  const snapshot = f.snapshot;
  if (snapshot !== undefined) f.later(BACK_MS, "snapshot", snapshot);
  for (const e of f.events) f.later(BACK_MS, "event", e);
  for (const l of f.live) f.later(BACK_MS, "live", l);
  f.snapshot = undefined;
  f.events = [];
  f.live = [];
  history(f, input);
  // The queued message goes on the reconnect and the hub takes it: it shows in the held chat as sent.
  const page = obj(f.output("chat_history", input));
  const last = arr(page["messages"]).filter((m) => obj(m)["seq"] !== undefined).at(-1);
  const seq = typeof obj(last)["seq"] === "number" ? (obj(last)["seq"] as number) + 1 : 1;
  f.answer("chat_send", { clientRequestId: "offline-1" }, {
    message: {
      messageId: `m${String(seq)}`,
      projectRef: input["projectRef"],
      seq,
      author: "human",
      text: OFFLINE_SENDS.queued,
      createdAt: f.now,
      state: "final",
      by: "laptop",
      clientRequestId: "offline-1",
      delivery: "turn",
    },
  });
  return f.settleAt(BACK_MS + 1300);
};

/**
 * `typical` (its lead at work, on your newest message, so the turn is yours and the composer has Stop); the computer
 * sleeps for the night and wakes `awayMs` before the fixture's now, once the chat is up (QA opens the route once the
 * fixture settles): its reads had landed long before the sleep.
 */
const waking = (base: Fixture, name: string, note: string, awayMs: number): Fixture => {
  const f = Fixture.from(base, name, note);
  const hub = f.state.phase === "live" ? f.state.hub : "";
  const now = Date.parse(f.now);
  const ref = firstProject(f);
  const projectRef = { ...ref };
  const newest = obj(f.output("chat_history", { projectRef }));
  const last = Number(arr(newest["messages"]).filter(isObject).at(-1)?.["seq"]);
  if (!Number.isFinite(last)) throw new Error(`${name}: storefront's chat has no newest page`);
  const seq = last + 1;
  const createdAt = at(f.now, -10_000);
  const message: JsonObject = { messageId: `m${String(seq)}`, projectRef, seq, author: "human", text: "Can you check the totals too?", attachments: [], createdAt, state: "final", delivery: "turn", by: "laptop", clientRequestId: "waking-1" };
  const state = setChatState(f, ref, { needsYou: false, leadWorking: true, lastSeq: seq, lastMessageAt: createdAt });
  f.answer("chat_history", { projectRef }, { ...newest, messages: [...arr(newest["messages"]), message], moreAfter: false, state });
  f.answer("chat_history", { projectRef, after: seq }, { messages: [], moreBefore: true, moreAfter: false, state });
  // The words main gives a hub it was just connected to that doesn't answer in time (src/main/hub/explain.ts).
  const loss = explainAbandon(hub, "not-ready", false, true);
  f.later(WOKE_MS, "state", { phase: "retrying", hub, ...loss, retryAt: now + 500, waking: now - awayMs });
  return f.settleAt(500);
};

/** When the wake comes: after the chat has opened and read its history. */
const WOKE_MS = 4000;

export default defineGroup({
  fixtures: (base) => [
    (() => {
      const f = Fixture.from(base("chat-long"), "offline-held", "The workspace doesn't answer; the last launch's cache holds the bots and storefront's chat, with one message queued.");
      const down = base("hub-unreachable").state;
      // The next attempt counted from this fixture's own clock, not the base's.
      f.state = down.phase === "retrying" ? { ...down, retryAt: Date.parse(f.now) + 8000 } : down;
      f.cache = heldCache(f, f.state.phase === "retrying" ? f.state.hub : "");
      return f;
    })(),
    waking(base("typical"), "offline-waking", "The computer just woke; the link that was live is dialled again and hasn't answered yet.", 2_000),
    waking(base("typical"), "offline-waking-long", "The computer woke a minute ago and the workspace still doesn't answer.", 60_000),
    reread(base("chat-long"), "offline-reread", "Back online; storefront's chat from the cache isn't read again yet, so it is marked as last known.", (f, input) => {
      const page = f.output("chat_history", input);
      // Longer than any QA run: the read is still out when the shot is taken.
      if (page !== undefined) f.answer("chat_history", input, page, 600_000);
    }),
    reread(base("chat-long"), "offline-reread-failed", "Back online; reading storefront's chat again failed, so it stays marked as last known, with why and Retry.", (f, input) => {
      f.fail("chat_history", input, { code: "timeout", message: "The workspace didn't answer chat_history within 15 s." });
    }),
  ],
});
