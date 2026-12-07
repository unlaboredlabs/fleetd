import { describe, expect, it } from "vitest";
import { compareVersions, hubOrigin, normalizeCode, protocolFit, readAppPair } from "./pairing";

describe("normalizeCode", () => {
  it("takes any case, spacing and hyphens, and Crockford look-alikes, as the hub does", () => {
    expect(normalizeCode(" abcd-2345 ")).toBe("ABCD-2345");
    expect(normalizeCode("ABCD2345")).toBe("ABCD-2345");
    expect(normalizeCode("ab cd 23 45")).toBe("ABCD-2345");
    expect(normalizeCode("I0LO-ABCD")).toBe("1010-ABCD");
  });

  it("takes a long invite code in whole groups of four, normalised the same way", () => {
    expect(normalizeCode("abcd2345wxyz6789")).toBe("ABCD-2345-WXYZ-6789");
    expect(normalizeCode(" abcd-2345 wxyz-678O ")).toBe("ABCD-2345-WXYZ-6780");
    expect(normalizeCode("ab-cd-23-45-wx-yz-67-89-il0o")).toBe("ABCD-2345-WXYZ-6789-1100");
    expect(normalizeCode("ABCD".repeat(8))).toBe(Array(8).fill("ABCD").join("-"));
  });

  it("refuses what can't be a code", () => {
    expect(normalizeCode("ABCD-234")).toBeNull();
    // Only whole groups of four, up to 32 characters.
    expect(normalizeCode("ABCD-2345-WX")).toBeNull();
    expect(normalizeCode("ABCD-2345-WXYZ-6789-ABC")).toBeNull();
    expect(normalizeCode("ABCD")).toBeNull();
    expect(normalizeCode("ABCD".repeat(9))).toBeNull();
    expect(normalizeCode("ABCD-2345-WXYZ-U789")).toBeNull();
    expect(normalizeCode("ABCD-23!5")).toBeNull();
    expect(normalizeCode("ABCD-U345")).toBeNull();
    expect(normalizeCode("")).toBeNull();
  });
});

describe("hubOrigin", () => {
  it("accepts bare hosts, http(s) and the ws URL a key was saved with", () => {
    expect(hubOrigin("127.0.0.1:4790")).toEqual({ ok: true, origin: "http://127.0.0.1:4790" });
    expect(hubOrigin(" http://hub.tail1234.ts.net:4790/ ")).toEqual({ ok: true, origin: "http://hub.tail1234.ts.net:4790" });
    expect(hubOrigin("wss://hub.example.com/app")).toEqual({ ok: true, origin: "https://hub.example.com" });
    expect(hubOrigin("ws://[::1]:4790/app")).toEqual({ ok: true, origin: "http://[::1]:4790" });
  });
});

describe("readAppPair", () => {
  const text = JSON.stringify({ hub: "http://127.0.0.1:4790", code: "ABCD-2345", expiresAt: "2026-10-18T10:15:00Z" });
  const at = Date.parse("2026-10-18T10:15:00Z");

  it("reads the file and decides expiry", () => {
    expect(readAppPair(text, at - 1)).toEqual({ hub: "http://127.0.0.1:4790", code: "ABCD-2345", expired: false });
    expect(readAppPair(text, at)?.expired).toBe(true);
  });
});

describe("versions", () => {
  it("says which side of the protocol is behind", () => {
    expect(protocolFit(1)).toBe("ok");
    expect(protocolFit(2)).toBe("app-older");
  });

  it("orders versions numerically and refuses to guess", () => {
    expect(compareVersions("0.10.0", "0.9.3")).toBe(1);
    // A published build (release.version-scheme) is newer than every day-numbered or edge build before it, which is
    // what electron-updater's own semver compare decides too: apps on 2026.11.23.x update to 0.9.x.
    expect(compareVersions("0.9.0+20261124.abc1234", "0.0.0-edge.202611231632.1+1333328")).toBe(1);
    expect(compareVersions("0.0.0-edge.202611231632.1+1333328", "0.9.0+20261124.abc1234")).toBe(-1);
    expect(compareVersions("0.9.1+20261124.abc1234", "0.9.0+20261124.def5678")).toBe(1);
    expect(compareVersions("v0.4.2", "0.4.2")).toBe(0);
    expect(compareVersions("0.5.0-nightly.3", "0.5.0")).toBe(-1);
    expect(compareVersions("dev", "0.5.0")).toBeNull();
  });
});
