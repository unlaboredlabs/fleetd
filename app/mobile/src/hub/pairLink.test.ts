import { describe, expect, it } from "vitest";
import { isPairLink, pairLinkStep, parsePairLink, pastedPair } from "./pairLink";

describe("parsePairLink", () => {
  it("reads the hub's origin and the code from a QR code's link", () => {
    expect(parsePairLink("fleetd://pair?hub=http%3A%2F%2Fdevbox.tail1234.ts.net%3A4790&code=abcd-2345")).toEqual({ ok: true, hub: "http://devbox.tail1234.ts.net:4790", code: "ABCD-2345" });
    expect(parsePairLink(" FLEETD://pair/?code=ABCD2345&hub=https%3A%2F%2Fhub.example.com%2F ")).toEqual({ ok: true, hub: "https://hub.example.com", code: "ABCD-2345" });
    // An address as typed: plain HTTP, and the code's look-alike letters read as digits, as when typed.
    expect(parsePairLink("fleetd://pair?hub=100.104.0.1:4790&code=abcd-234O")).toEqual({ ok: true, hub: "http://100.104.0.1:4790", code: "ABCD-2340" });
  });

  // The desktop's fleetd:// links take the same lengths (app/desktop/src/shared/app.test.ts, the same table).
  it("takes a code of 2 to 8 groups of four, with dashes or without, and neither 1 nor 9", () => {
    const groups = ["ABCD", "2345", "WXYZ", "6789", "KMNP", "QRST", "VWXY", "Z234", "ABCD"];
    for (let n = 1; n <= 9; n++) {
      for (const code of [groups.slice(0, n).join("-"), groups.slice(0, n).join("").toLowerCase()]) {
        const out = parsePairLink(`fleetd://pair?hub=https%3A%2F%2Facme.fleetd.dev&code=${code}`);
        expect(out?.ok, `${String(n)} groups: ${code}`).toBe(n >= 2 && n <= 8);
      }
    }
  });

  it("is null for anything but a pairing link", () => {
    for (const text of ["https://fleetd.sh", "fleetd://chat?key=a", "ABCD-2345", "", "fleetd://pairing?hub=x&code=y"]) {
      expect(parsePairLink(text)).toBeNull();
      expect(isPairLink(text)).toBe(false);
    }
  });
});

describe("pastedPair", () => {

  it("refuses a code-shaped run that isn't a code whole, never pasting the part before it", () => {
    const shape = { ok: false, note: "A pairing code is letters and digits in two or more groups of four, like ABCD-2345." };
    expect(pastedPair("ABCD-2345-U789")).toEqual(shape);
    expect(pastedPair("ABCD-2345-WXYZ-U789")).toEqual(shape);
  });
});

describe("pairLinkStep", () => {
  const LINK = "fleetd://pair?hub=http%3A%2F%2Fdevbox.tail1234.ts.net%3A4790&code=abcd-2345";

  it("asks before pairing with a link from outside the app, naming the hub", () => {
    expect(pairLinkStep(LINK, "outside", null)).toEqual({
      t: "confirm",
      hub: "http://devbox.tail1234.ts.net:4790",
      code: "ABCD-2345",
      title: "Connect to devbox.tail1234.ts.net:4790?",
      message: "This phone pairs with the workspace at http://devbox.tail1234.ts.net:4790, which then sees it and sends it notifications. Connect only to a workspace you or your team run.",
    });
  });

  it("says a link to a team of fleetd cloud is one anyone can make, and only under the build's cloud domain", () => {
    const team = "fleetd://pair?hub=https%3A%2F%2Fsecurity.fleetd.dev&code=ABCD-2345-WXYZ-6789";
    expect(pairLinkStep(team, "outside", null, "fleetd.dev")).toMatchObject({
      t: "confirm",
      title: "Connect to security.fleetd.dev?",
      message: "This is a fleetd cloud workspace. Anyone can make one, so join only if you know who sent you this link. This phone then gets its notifications.",
    });
    // A build with no cloud, and a hub elsewhere, ask as before.
    expect(pairLinkStep(team, "outside", null, null)).toMatchObject({ message: expect.stringContaining("Connect only to a workspace you or your team run.") });
    expect(pairLinkStep(LINK, "outside", null, "fleetd.dev")).toMatchObject({ message: expect.stringContaining("Connect only to a workspace you or your team run.") });
  });

  it("never pairs a paired phone, refuses a broken link, and ignores anything else", () => {
    expect(pairLinkStep(LINK, "outside", "devbox")).toMatchObject({ t: "paired", title: "Connected to devbox" });
    // Seen on the Duo: its key revoked on the workspace, the workspace's new pairing link said "Connected to …,
    // disconnect under Settings first": it pairs again instead, asking first.
    expect(pairLinkStep(LINK, "outside", "devbox", null, "phone", "http://devbox.tail1234.ts.net:4790/")).toEqual({
      t: "repair",
      hub: "http://devbox.tail1234.ts.net:4790",
      code: "ABCD-2345",
      title: "Pair Again with devbox?",
      message: "devbox refused this phone's key. This code pairs it again.",
    });
    // Another workspace's link, or a key that still works: as before.
    expect(pairLinkStep(LINK, "outside", "devbox", null, "phone", "https://other.example")).toMatchObject({ t: "paired" });
    expect(pairLinkStep("fleetd://pair?code=ABCD-2345", "outside", null)).toMatchObject({ t: "refuse", failure: { message: "This pairing QR code has no workspace address or no code." } });
    expect(pairLinkStep("https://example.com", "scanner", null)).toEqual({ t: "ignore" });
  });
});

