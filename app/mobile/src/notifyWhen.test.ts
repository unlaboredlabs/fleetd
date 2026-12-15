import { describe, expect, it } from "vitest";
import type { ChatMessage, HumanRequest } from "./desktop";
import { notificationPlace, worthNotifying } from "./notifyWhen";

const at = (author: string, iso: string) => ({ author, createdAt: iso }) as ChatMessage;
const opened = Date.parse("2026-12-11T10:00:00Z");

describe("the notifications question", () => {
  it("waits for a return to the list, not a detour to connect a model or the first reply", () => {
    expect(notificationPlace("before", "Home")).toBe("before");
    const reading = notificationPlace("before", "Chat");
    expect(reading).toBe("chat");
    expect(notificationPlace(reading, "Settings")).toBe("chat");
    expect(notificationPlace(reading, "Home")).toBe("left");
    expect(notificationPlace("left", "Chat")).toBe("chat");
  });

  it("waits while nothing happened since the app opened: the chats' older replies and the person's own messages don't count", () => {
    expect(worthNotifying({ requests: undefined, latest: {} }, opened)).toBe(false);
    expect(worthNotifying({ requests: [], latest: { a: [at("lead", "2026-12-11T09:59:00Z"), at("human", "2026-12-11T10:01:00Z"), at("system", "2026-12-11T10:02:00Z")] } }, opened)).toBe(false);
  });

  it("comes with the first lead reply after the app opened, or a request open for the person", () => {
    expect(worthNotifying({ requests: [], latest: { a: [at("human", "2026-12-11T10:01:00Z"), at("lead", "2026-12-11T10:01:20Z")] } }, opened)).toBe(true);
    expect(worthNotifying({ requests: [{} as HumanRequest], latest: {} }, opened)).toBe(true);
  });
});
