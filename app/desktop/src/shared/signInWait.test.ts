// The wait never says it's done: only the link showing ends it. Past the typical time it says Still working.
import { describe, expect, it } from "vitest";
import { COMPUTER_START_MS, LINK_MS, signInWait } from "./signInWait";

describe("signInWait", () => {
  it("names the computer starting, then the provider's sign-in, then Still working, and never fills the bar", () => {
    expect(signInWait(1_000, "Google", "computer").label).toBe("Starting a computer for your sign-in…");
    expect(signInWait(COMPUTER_START_MS + 500, "Google", "computer").label).toBe("Opening Google's sign-in…");
    const late = signInWait(COMPUTER_START_MS + LINK_MS + 1_000, "Google", "computer");
    expect(late).toMatchObject({ label: "Still working…", slow: true });
    for (const ms of [0, 5_000, 13_000, 60_000, 600_000]) expect(signInWait(ms, "Google", "computer").fraction).toBeLessThan(1);
    expect(signInWait(600_000, "Google", "computer").fraction).toBeGreaterThan(signInWait(20_000, "Google", "computer").fraction);
  });

  it("starts no computer on a machine of the team's own", () => {
    expect(signInWait(0, "ChatGPT", "machine").label).toBe("Opening ChatGPT's sign-in…");
  });

  it("never says a computer starts for a link from the cloud's own server", () => {
    expect(signInWait(0, "OpenAI", "server").label).toBe("Getting OpenAI's sign-in link…");
  });
});
