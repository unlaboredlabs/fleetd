import { describe, expect, it } from "vitest";
import { actionLine, frameSize, nodeLine, placeOf, waitingFor, type SessionAction } from "./model";

const act = (at: number, kind: SessionAction["kind"], more: Partial<SessionAction> = {}): SessionAction => ({ at, by: "agent", kind, ...more });

describe("actionLine", () => {
  it("says a sign-in was filled from the vault, for which site, and nothing of the login itself", () => {
    const line = actionLine(act(6_000, "fill_login", { target: "Email and Password", credential: { site: "example.com", source: "1password" } }));
    expect(line).toEqual({ who: "agent", words: "Signed in to example.com from the vault", tone: "default", login: true });
  });

  it("logs where a person typed, never what", () => {
    expect(actionLine({ at: 0, by: "person", kind: "type", target: "Code", text: "482913" }).words).toBe("You typed into “Code”");
    expect(actionLine(act(0, "type", { target: "Discount code", text: "SAVE10" })).words).toBe("Typed “SAVE10” into “Discount code”");
  });
});

describe("a step's page snapshot", () => {
  it("says where a secret came from and never shows it", () => {
    expect(nodeLine({ depth: 2, role: "textbox", name: "Password", secret: "vault" })).toEqual({ role: "textbox", name: "“Password”", hidden: "filled from 1Password, hidden" });
    expect(nodeLine({ depth: 1, role: "textbox", name: "6-digit code", secret: "person" })).toEqual({ role: "textbox", name: "“6-digit code”", hidden: "typed by you, hidden" });
    expect(nodeLine({ depth: 2, role: "textbox", name: "Email", value: "qa@acme.test" })).toEqual({ role: "textbox", name: "“Email”", value: "qa@acme.test" });
  });
});

describe("waitingFor", () => {
  it("shows a stream failure note instead of a silent waiting message", () => {
    expect(waitingFor({ kind: "android" })).toBe("Waiting for the emulator…");
    expect(waitingFor({ kind: "android", note: "no video or live view: the screen's stream ended" })).toBe(
      "no video or live view: the screen's stream ended",
    );
  });
});

describe("frameSize", () => {
  it("falls back to picture or decoded video dimensions when no JPEG image has arrived", () => {
    expect(frameSize(undefined, undefined, undefined)).toBeUndefined();
    expect(frameSize(undefined, { width: 576, height: 1280 }, undefined)).toEqual({ width: 576, height: 1280 });
    expect(frameSize(undefined, undefined, { on: true, width: 576, height: 1280 })).toEqual({ width: 576, height: 1280 });
    expect(frameSize(undefined, undefined, { on: false, width: 576, height: 1280 })).toBeUndefined();
  });
});

describe("placeOf", () => {
  it("names a browser's site, and a device by what it is rather than as a browser", () => {
    expect(placeOf({ actions: [act(0, "open", { target: "https://shop.example.com/cart" })] })).toEqual({ words: "In a browser on", site: "shop.example.com" });
    expect(placeOf({ actions: [] })).toEqual({ words: "In a browser" });
    expect(placeOf({ kind: "ios", actions: [] })).toEqual({ words: "On an iOS simulator" });
    expect(placeOf({ kind: "android", actions: [act(0, "open", { target: "https://shop.example.com" })] })).toEqual({ words: "On an Android emulator" });
  });
});
