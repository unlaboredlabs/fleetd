import { describe, expect, it } from "vitest";
import { noCloud, pairLinkStep, signInAgain } from "./pairLink";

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


it("an app built without fleetd cloud says why it can't use a cloud code, and only on an iPhone sends to a store", () => {
  expect(noCloud(true).message).toBe("It was built without fleetd cloud, so it pairs only with a workspace you run yourself. For fleetd cloud, get fleetd from the App Store.");
  expect(noCloud(false).message).toBe("It was built without fleetd cloud, so it pairs only with a workspace you run yourself.");
});

it("a workspace of the account signed in is signed in to again, never paired with a code", () => {
  const { title, words } = signInAgain("iPhone", "Acme");
  expect(title).toBe("Sign In to Acme Again");
  expect(words).toContain("sign-in on this iPhone has ended");
  expect(words).not.toMatch(/pair|code/iu);
});
