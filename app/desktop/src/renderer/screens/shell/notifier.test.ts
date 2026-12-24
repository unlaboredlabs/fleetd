// Who hears what in a team: only the person who asked is told it is done, and what waits on someone reaches them at once.
import { describe, expect, it } from "vitest";
import { attentionEvent, FALLBACK_POLICY, Notifier, Requests, type AttentionEvent, type DueContext } from "./notifier";

const MAX = "p_maxmaxma";
const ADA = "p_adaadaad";
const ref = { machineId: "devbox", projectId: "p-lantern" };

const wrote = (person: string, how: "whole" | "beside" = "whole") => ({
  type: "chat.message",
  ...ref,
  data: { projectRef: ref, messageId: "m1", seq: 1, author: "human", state: "final", ...(how === "whole" ? { message: { author: "human", person: { personId: person, name: "Someone" } } } : { personId: person }) },
});
const state = (data: Record<string, unknown>) => ({ type: "chat.waiting", ...ref, data: { projectRef: ref, lastSeq: 1, needsYou: false, leadWorking: false, ...data } });
const card = (messageId: string, person: string, kind = "command_approval") => ({ messageId, kind, for: person });
const opened = (attention: "loud" | "urgent") => ({ type: "request.opened", ...ref, attention, summary: "Q1 open: npm publish", data: { requestId: "Q1", kind: "approval", state: "open" } });
const idle = () => false;

/** One person's app: what it posts, as useNotifications feeds it. */
const app = (me: string, ctx: Partial<DueContext> = {}, policy = FALLBACK_POLICY) => {
  const requests = new Requests();
  const notifier = new Notifier();
  return (event: Record<string, unknown>, at: number): string | undefined => {
    const seen: AttentionEvent | null = requests.see(event, idle, me) ?? attentionEvent(event);
    if (seen !== null) notifier.push(seen);
    return notifier.due(at, policy, { stillNeeded: () => true, ...ctx })?.body;
  };
};

const minute = 60_000;

describe("the lead finished what you asked", () => {
  for (const how of ["whole", "beside"] as const)
    it(`is told to the person who asked, and to nobody else (the message ${how === "whole" ? "in its event" : "too long for its event"})`, () => {
      for (const [me, told] of [[MAX, "The lead finished what you asked"], [ADA, undefined]] as const) {
        const see = app(me);
        see(wrote(MAX, how), 0);
        see(state({ leadWorking: true }), 1);
        expect(see(state({}), 2)).toBe(told);
      }
    });

  it("is told to who asked when the lead's question is for someone else", () => {
    const see = app(MAX);
    see(wrote(MAX), 0);
    see(state({ leadWorking: true }), 1);
    expect(see(state({ needsYou: true, needsYouFor: [ADA] }), 2)).toBe("The lead finished what you asked");
  });
});

describe("what waits on you", () => {
  it("gets through right after another notification, to the person it waits on alone", () => {
    const waits = state({ leadWorking: true, needsYou: true, needsYouFor: [MAX], openItems: [card("m3", MAX)] });
    for (const [me, told] of [[MAX, "The lead asks for your approval"], [ADA, undefined]] as const) {
      const see = app(me);
      see(wrote(me), 0);
      see(state({ leadWorking: true }), 1);
      expect(see(state({}), 2)).toBe("The lead finished what you asked");
      see(opened("loud"), 4 * minute);
      expect(see(waits, 4 * minute)).toBe(told);
    }
  });

  it("is said once, and again for the next card, not for each change of the chat", () => {
    const see = app(MAX);
    const waits = (...ids: string[]) => state({ needsYou: true, needsYouFor: [MAX], openItems: ids.map((id) => card(id, MAX, id === "m4" ? "secret_request" : undefined)) });
    expect(see(waits("m3"), 0)).toBe("The lead asks for your approval");
    expect(see({ ...waits("m3"), data: { ...waits("m3").data, status: { at: "", line: "Checking prices" } } }, minute)).toBeUndefined();
    expect(see(waits("m3", "m4"), 2 * minute)).toBe("The lead asks for a secret");
  });

  it("a question of yours gets through too", () => {
    const see = app(MAX);
    see(wrote(MAX), 0);
    see(state({ leadWorking: true }), 1);
    see(state({}), 2);
    expect(see(state({ needsYou: true, needsYouFor: [MAX] }), minute)).toBe("The lead is waiting for your reply");
  });

  it("in quiet hours only for money or what can't be undone, and only to that person", () => {
    const quiet = { coalesceMs: 20 * minute, quiet: [[0, 1000 * minute]] as const };
    const waits = state({ needsYou: true, needsYouFor: [MAX], openItems: [card("m3", MAX)] });
    for (const [me, attention, told] of [[MAX, "loud", undefined], [MAX, "urgent", "The lead asks for your approval"], [ADA, "urgent", undefined]] as const) {
      const see = app(me, {}, quiet);
      see(opened(attention), 1);
      expect(see(waits, 2)).toBe(told);
    }
  });
});
