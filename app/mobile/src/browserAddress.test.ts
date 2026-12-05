// The phone's Browser Address page as words and changes: who sees it, the choice on screen, the computers as the sheet
// lists them, a workspace from before the tools, and a pasted proxy checked before it's sealed (never sent in the clear).
import { describe, expect, it } from "vitest";
import type { BrowserEgressState } from "../../desktop/src/shared/contracts";
import { browserAddressShown, changedWords, choiceWords, machineWords, proxyChange, proxyLine, readWords, shownChoice } from "./browserAddress";

const state: BrowserEgressState = {
  mode: "off",
  address: "203.0.113.7",
  hubBoxKey: "box-key",
  machines: [
    { machineId: "studio", name: "Studio Mac", online: true },
    { machineId: "laptop", name: "Laptop", online: false },
  ],
};

describe("browser address on the phone", () => {
  it("shows on a cloud workspace for its admins only", () => {
    expect(browserAddressShown({ cloud: true }, true)).toBe(true);
    expect(browserAddressShown({ cloud: true }, false)).toBe(false);
    expect(browserAddressShown({ cloud: true }, undefined)).toBe(false);
    expect(browserAddressShown({}, true)).toBe(false);
  });

  it("shows the kept choice until another is picked, and one from a newer workspace as Off", () => {
    expect(shownChoice(state, null)).toBe("off");
    expect(choiceWords(shownChoice({ ...state, mode: "machine" }, null))).toBe("Through my computer");
    expect(shownChoice({ ...state, mode: "machine" }, "proxy")).toBe("proxy");
    expect(choiceWords(shownChoice({ ...state, mode: "tunnel" }, null))).toBe("Off");
  });

  it("lists an offline computer as offline", () => {
    expect(state.machines.map(machineWords)).toEqual(["Studio Mac", "Laptop (offline)"]);
  });

  it("says plainly when the workspace doesn't have the tools yet", () => {
    expect(readWords({ code: "not_found", message: "no tool browser_egress_get" })).toBe("This workspace can't send its browsers out through another address yet.");
    expect(readWords({ code: "forbidden", message: "Only owners and admins." })).toBe("Couldn't read where the workspace's browsers go out: Only owners and admins.");
  });

  it("seals a good proxy URL to the workspace's key, and refuses a bad one without echoing it", () => {
    const sealed: { value: unknown; key: string }[] = [];
    const seal = (value: unknown, key: string) => (sealed.push({ value, key }), "c2VhbGVk");
    expect(proxyChange("  http://u:hunter2@proxy.example.com:8080 ", "box-key", seal)).toEqual({ ok: true, input: { mode: "proxy", proxySealed: "c2VhbGVk" } });
    expect(sealed).toEqual([{ value: { url: "http://u:hunter2@proxy.example.com:8080" }, key: "box-key" }]);
    const bad = proxyChange("ftp://u:hunter2@proxy.example.com:21", "box-key", seal);
    expect(bad).toEqual({ ok: false, problem: "The proxy's URL starts with http://, https:// or socks5://." });
    expect(JSON.stringify(bad)).not.toContain("hunter2");
    expect(proxyChange("socks5://u:p@proxy.example.com", "box-key", seal)).toMatchObject({ ok: false });
    expect(sealed).toHaveLength(1);
    expect(proxyChange("http://proxy.example.com:3128", "bad-key", () => null)).toEqual({ ok: false, problem: "The workspace's key didn't come through. Try again." });
  });

  it("names the kept proxy without its password, or says what to paste", () => {
    expect(proxyLine({ ...state, mode: "proxy", proxy: { scheme: "socks5", host: "proxy.example.com", port: 1080 } })).toBe("Now socks5://proxy.example.com:1080. Paste a new URL to change it.");
    expect(proxyLine({ ...state, mode: "proxy", proxy: { scheme: "http", host: "2a02:a46c:fae8:0:3a05:25ff:fe3a:f7bd", port: 28473 } })).toBe(
      "Now http://[2a02:a46c:fae8:0:3a05:25ff:fe3a:f7bd]:28473. Paste a new URL to change it.",
    );
    expect(proxyLine(state)).toContain("http, https or socks5");
  });

  it("says when it was last changed and by whom", () => {
    const now = Date.parse("2026-12-05T12:00:00.000Z");
    expect(changedWords({ changedAt: "2026-12-05T09:00:00.000Z", changedBy: "Sam Rivera" }, now)).toBe("3 hours ago by Sam Rivera");
    expect(changedWords({ changedAt: "2026-12-05T11:59:30.000Z" }, now)).toBe("just now");
    expect(changedWords({}, now)).toBeUndefined();
  });
});
