import { describe, expect, it } from "vitest";
import { cloudDomain, readSignIn, teamOrigin } from "./accounts";

const TEAM = { id: "team_1", name: "acme", url: "https://acme.fleetd.dev", pairingCode: "ABCD-2345" };

describe("the accounts service's answers", () => {

  it("refuses an answer it can't trust: a bad code, too many teams", () => {
    const base = { email: "sam@acme.example", sessionId: "s1", teams: [TEAM] };
    expect(readSignIn({ ...base, invitations: {} })).toBeNull();
    expect(readSignIn({ ...base, teams: [{ ...TEAM, pairingCode: "nope" }] })).toBeNull();
    expect(readSignIn({ ...base, teams: Array.from({ length: 51 }, () => TEAM) })).toBeNull();
    expect(readSignIn(null)).toBeNull();
  });
});

describe("which addresses are fleetd cloud's", () => {
  const ACCOUNTS = "https://accounts.fleetd.dev";

  it("takes a team address only under the accounts host's parent domain", () => {
    expect(cloudDomain(ACCOUNTS)).toBe("fleetd.dev");
    expect(teamOrigin("https://acme.fleetd.dev", ACCOUNTS, false)).toBe("https://acme.fleetd.dev");
    expect(teamOrigin("https://Acme.fleetd.dev/", ACCOUNTS, false)).toBe("https://acme.fleetd.dev");
    for (const url of [
      "https://acme.fleetd.dev.evil.example",
      "https://evilfleetd.dev",
      "https://fleetd.dev",
      "https://acme.example",
      "http://acme.fleetd.dev",
      "https://acme.fleetd.dev/x",
      "https://u@acme.fleetd.dev",
      "https://acme.fleetd.dev/?x=1",
    ]) {
      expect(teamOrigin(url, ACCOUNTS, false), url).toBeNull();
    }
  });

  it("keeps the local stand-in's exception: http on 127.0.0.1, in a local build only", () => {
    expect(teamOrigin("http://127.0.0.1:4790", "http://127.0.0.1:9", true)).toBe("http://127.0.0.1:4790");
    expect(teamOrigin("http://127.0.0.1:4790", ACCOUNTS, false)).toBeNull();
    expect(teamOrigin("http://10.0.0.1", ACCOUNTS, true)).toBeNull();
  });
});
