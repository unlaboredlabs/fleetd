// The browser's notifications (browser.ts browserNotify), with Notification faked: permission is asked from a click only.
import { describe, expect, it } from "vitest";
import { browserNotify, type NotificationApi } from "./browser";

const fake = (permission: NotificationPermission, answer: NotificationPermission = "granted") => {
  const asked: number[] = [];
  const shown: string[] = [];
  class Fake {
    static permission = permission;
    static requestPermission() {
      asked.push(1);
      Fake.permission = answer;
      return Promise.resolve(answer);
    }
    onclick: ((this: never, ev: Event) => unknown) | null = null;
    constructor(title: string) {
      shown.push(title);
    }
    close() {}
  }
  return { api: Fake as unknown as NotificationApi, asked, shown };
};

const options = { body: "", tag: "test" };

describe("browserNotify", () => {

  it("never asks without a click, which Safari and Firefox would ignore or deny for good", async () => {
    const n = fake("default");
    expect(await browserNotify(n.api, () => false)("Hi", options, () => undefined)).toBe(false);
    expect(n.asked).toHaveLength(0);
    expect(n.shown).toEqual([]);
  });

  it("asks once a page for the bots' own, and again only on Settings' test", async () => {
    const n = fake("default", "default");
    const notify = browserNotify(n.api, () => true);
    await notify("Fern answered", { body: "", tag: "chat:1" }, () => undefined);
    await notify("Fern answered", { body: "", tag: "chat:1" }, () => undefined);
    expect(n.asked).toHaveLength(1);
    await notify("fleetd", options, () => undefined);
    expect(n.asked).toHaveLength(2);
  });
});
