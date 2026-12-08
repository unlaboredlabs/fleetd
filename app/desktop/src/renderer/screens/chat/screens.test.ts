import { describe, expect, it } from "vitest";
import type { ChatItem } from "../../src/data/chat";
import { chatRows, type Row } from "./model";
import type { BrowserSession as HubSession } from "../../../shared/contracts";
import { fromHub } from "../sessions/hub";
import { chatScreens, withScreens } from "./screenRows";
import { cardView } from "./screens";

const at = (d: number, h: number, m = 0) => new Date(Date.UTC(2026, 9, d, h, m)).toISOString();
const NOW = Date.parse(at(19, 18));
const item = (id: string, author: ChatItem["author"], time: string): ChatItem => ({ id, author, kind: "message", text: `text ${id}`, at: time, attachments: [], state: "sent" });
const rows = (items: ChatItem[], hasOlder = false) => chatRows({ items, hasOlder, loadingOlder: false, nowMs: NOW, timeZone: "UTC" });
const keys = (r: readonly Row[]) => r.map((x) => x.key);

describe("a screen's card in the chat", () => {
  const items = [item("a", "human", at(18, 9)), item("b", "lead", at(19, 9)), item("c", "lead", at(19, 10))];

  it("shows a screen listed twice once, so no two rows share a key", () => {
    const twice = [{ id: "s1", at: at(19, 9, 30) }, { id: "s1", at: at(19, 9, 30) }];
    expect(keys(withScreens(rows(items), twice, { hasOlder: false, newer: false })).filter((k) => k === "screen:s1")).toHaveLength(1);
  });
});

describe("which screens the chat shows", () => {
  const hub = (sessionId: string, more: Partial<HubSession> = {}): HubSession => ({
    sessionId,
    projectRef: { machineId: "devbox", projectId: "grokdemo" },
    threadId: "t1",
    purpose: "check the page",
    state: "live",
    control: "agent",
    startedAt: at(19, 9),
    ...more,
  });

  it("from a hub that doesn't say when it asked, one asking now, where it opened", () => {
    expect(chatScreens([hub("s-old", { takeoverReason: "a captcha" }), hub("s-taken", { control: "human", takeoverReason: "x" })])).toEqual([{ id: "s-old", at: at(19, 9) }]);
  });

  it("keeps one that ended while it asked, with Ask again and no Take over, until its agent is asked again", () => {
    const ended = hub("s-gone", { state: "lost", endedAt: at(19, 10), asked: { reason: "a captcha", at: at(19, 9, 30) }, endedAsking: { at: at(19, 10) } });
    expect(chatScreens([ended])).toEqual([{ id: "s-gone", at: at(19, 9, 30) }]);
    const card = cardView(fromHub(ended, { laneId: "l1", title: "Sign in" }), "grokdemo", NOW);
    expect(card).toMatchObject({ state: "Ended", line: "This browser session ended before you took over", action: "askAgain" });

    const again = { ...ended, endedAsking: { at: at(19, 10), askedAgain: at(19, 11) } };
    expect(chatScreens([again])).toEqual([]);
    expect(cardView(fromHub(again, { laneId: "l1", title: "Sign in" }), "grokdemo", NOW).action).toBe("none");
  });
});
