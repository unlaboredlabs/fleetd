// The app's errors for the workspace's log (appErrors.ts): a report says where (screen, folded or not, build) and the
// stack, never quoted text; it is on disk before it is sent, a fatal one waits for the next start, and one the link
// dropped goes again while one the workspace can't take doesn't.
import { describe, expect, it } from "vitest";
import type { AppErrorReport } from "./desktop";
import { keeper, parsePending, RECOVER_GAP_MS, recovers, reportOf, scrub, type Build, type Send } from "./appErrors";

const BUILD: Build = { platform: "ios", build: "115", update: "embedded", os: "27.1", device: "iPhone19,4" };
const FOLDED = { width: 466.3, height: 678 };
const NOW = Date.parse("2026-11-26T19:18:20Z");

describe("A report", () => {

  it("keeps no quoted text longer than a name, in the message or the stack", () => {
    const words = "JSON Parse error: Unexpected token in \"meet me at the station at nine, love\"";
    expect(scrub(words)).toBe("JSON Parse error: Unexpected token in \"…\"");
    expect(scrub("Cannot read property 'title' of undefined")).toBe("Cannot read property 'title' of undefined");
    const error = new Error(words);
    const r = reportOf(error, { fatal: false, window: FOLDED }, BUILD, NOW);
    expect(r.message).not.toContain("station");
    expect(r.stack).not.toContain("station");
  });
});

/** A keeper on a disk of its own, and every save it made. */
const kept = (start: AppErrorReport[] = []) => {
  let disk: unknown = start;
  const saves: number[] = [];
  const k = keeper({
    load: () => disk,
    save: (list) => {
      disk = [...list];
      saves.push(list.length);
    },
    build: () => BUILD,
    window: () => FOLDED,
    now: () => NOW,
  });
  return { k, disk: () => parsePending(disk), saves };
};

const flushed = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("The keeper", () => {
  it("keeps a fatal error on disk before anything else, and sends it at the next start", async () => {
    const before = kept();
    const sent: AppErrorReport[][] = [];
    const send: Send = (errors) => {
      sent.push([...errors]);
      return Promise.resolve(true);
    };
    before.k.sendTo(send);
    before.k.at("Chat");
    before.k.note(new Error("the end"), { fatal: true });
    expect(before.disk()).toHaveLength(1);
    expect(before.disk()[0]).toMatchObject({ fatal: true, screen: "Chat", message: "Error: the end" });
    await flushed();
    expect(sent).toHaveLength(0);
    // The next start: the same file, a new keeper, a workspace to send to.
    const after = kept(before.disk());
    after.k.sendTo(send);
    await flushed();
    expect(sent).toEqual([[expect.objectContaining({ fatal: true, message: "Error: the end" })]]);
    expect(after.disk()).toEqual([]);
  });
});

describe("A fatal error", () => {
  const started = NOW - 60 * 60_000;

  it("ends the app when it started over a moment ago, so a fatal can't loop", () => {
    expect(recovers(started, NOW - 60_000, NOW)).toBe(false);
    expect(recovers(started, NOW - RECOVER_GAP_MS, NOW)).toBe(true);
    // A clock set back since: not a reason to end the app.
    expect(recovers(started, NOW + 60_000, NOW)).toBe(true);
  });
});
