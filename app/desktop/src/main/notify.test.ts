// The notification that something may still be running: its click opens Settings however late it comes.
import { beforeEach, expect, it, vi } from "vitest";
import { Notifier } from "./notify";
import { Opener } from "./opener";

const { shown, FakeNotification } = vi.hoisted(() => {
  const shown: Array<InstanceType<typeof FakeNotification>> = [];
  class FakeNotification {
    static isSupported = () => true;
    readonly listeners = new Map<string, () => void>();
    constructor(readonly options: { title: string; body: string }) {}
    on(event: string, listener: () => void): void {
      this.listeners.set(event, listener);
    }
    show(): void {
      shown.push(this);
    }
    close(): void {
      this.listeners.get("close")?.();
    }
  }
  return { shown, FakeNotification };
});
vi.mock("electron", () => ({ Notification: FakeNotification }));

beforeEach(() => void shown.splice(0));

it("holds the notification until it is clicked, as macOS drops the click of one that was collected", () => {
  const opener = new Opener();
  const command = vi.spyOn(opener, "command").mockImplementation(() => undefined);
  const notifier = new Notifier(opener);
  notifier.mayRemain("Alpha");
  notifier.mayRemain("Beta");
  expect(shown.map((n) => n.options.title)).toEqual(["Stopped Alpha", "Stopped Beta"]);
  expect(notifier.held).toBe(2);
  shown[0]?.listeners.get("click")?.();
  expect(command).toHaveBeenCalledWith("settings.open");
  expect(notifier.held).toBe(1);
  shown[1]?.close();
  expect(notifier.held).toBe(0);
});
