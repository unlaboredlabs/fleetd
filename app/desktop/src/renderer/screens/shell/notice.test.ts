// What a notification says: the bot's own words, never who runs it or an id.
import { describe, expect, it } from "vitest";
import type { ChatItem, ChatMessage } from "../../../shared/contracts";
import { latestOf, noticeWords } from "./latest";
import { FALLBACK_POLICY, Notifier } from "./notifier";

const projectRef = { machineId: "devbox", projectId: "p-lantern" };
const said = (text: string, more: Partial<ChatMessage> = {}): ChatMessage => ({ messageId: "m2", projectRef, seq: 2, author: "lead", state: "final", text, createdAt: "2026-12-24T18:00:00.000Z", ...more });
const card = (item: Record<string, unknown>): ChatMessage => said("", { item: { requestId: "Q7", state: "open", machineId: "devbox", ...item } as unknown as ChatItem });

/** The notification an event of `type` makes in a chat whose newest message is `m`. */
const shown = (type: string, m: ChatMessage) => {
  const notifier = new Notifier();
  notifier.push({ type, summary: "The event's own words", attention: "loud", project: projectRef, messageId: null });
  return notifier.due(0, FALLBACK_POLICY, { stillNeeded: () => true, nameOf: () => "Lantern", wordsOf: (_, kind) => noticeWords(latestOf([m]), kind) });
};

describe("a notification's words", () => {
  it("are how the bot's answer begins, under the bot's name", () => {
    expect(shown("chat.finished", said("## Bookings work\n\nThe **date bug** is fixed, and the page is live."))).toMatchObject({ title: "Lantern", body: "Bookings work The date bug is fixed, and the page is live." });
    expect(shown("chat.finished", said("A long answer. ".repeat(20)))?.body).toMatch(/^A long answer\. .*…$/u);
  });

  it("are the bot's question, also at the end of a long answer or on choices", () => {
    expect(shown("chat.waiting", said(`${"I looked at all of it. ".repeat(20)}\n\nWhich date do you want?`))?.body).toBe("Which date do you want?");
    expect(shown("chat.waiting", said(`${"I looked at all of it. ".repeat(20)}Which date do you want?`))?.body).toBe("Which date do you want?");
    const text = "Two ways to do it. ";
    const block = { v: 1, kind: "ask", question: "Which look?", options: [{ label: "Plain" }, { label: "Bold" }] } as unknown as NonNullable<NonNullable<ChatMessage["parts"]>[number]["block"]>;
    expect(shown("chat.waiting", said(text, { parts: [{ start: 0, end: text.length }, { start: text.length, end: text.length, block }] }))?.body).toBe("Which look?");
  });

  it("are what a card asks for, never its id", () => {
    expect(shown("request.opened", card({ kind: "command_approval", gated: { argv: ["npm", "publish"], class: "irreversible", reason: "Publish `lantern` 1.2", timeoutSec: 60 } }))?.body).toBe("Asks for your approval: Publish lantern 1.2");
    expect(shown("request.opened", card({ kind: "command_approval", permission: { requestId: "r", toolName: "WebFetch", summary: "https://shop.example/a", site: "shop.example" } }))?.body).toBe("Asks to open shop.example");
    expect(shown("request.opened", card({ kind: "secret_request", name: "stripe.test_key", sink: "env", text: "Stripe's test key" }))?.body).toBe("Asks for a secret: Stripe's test key");
  });

  it("stay the event's when the chat's newest line is yours", () => {
    expect(shown("chat.finished", said("ship it", { author: "human" }))?.body).toBe("The event's own words");
    expect(shown("machine.offline", said("Done."))?.body).toBe("The event's own words");
  });
});
