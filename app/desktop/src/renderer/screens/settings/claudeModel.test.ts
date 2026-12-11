// Which Claude account work runs on, in words: whose an account is, what a person's radio shows when they never
// chose, where a secret is sealed, and a pause on one account only.
import { describe, expect, it } from "vitest";
import { accountWords, boxesOf, runsOnLine, testLine, theirRunsOn } from "./claudeModel";

const bob = { personId: "p_cccccccc", name: "Bob Okafor" };
const sam = { personId: "p_aaaaaaaa", name: "Sam Rivera" };

describe("Claude accounts in words", () => {
  it("names an account by whose it is, never by its secret", () => {
    expect(accountWords({ kind: "hub" }, [])).toBe("the workspace's API key");
    expect(accountWords({ kind: "person", personId: sam.personId }, [sam, bob], bob.personId)).toBe("Sam Rivera's subscription");
    expect(accountWords({ kind: "person", personId: bob.personId }, [sam, bob], bob.personId)).toBe("your subscription");
    // A team with no machine of its own (a fleetd cloud team before its first computer): a machine's login is nothing.
    expect(runsOnLine({ kind: "machine_login" }, [], undefined, true)).toBe("Not connected.");
    expect(theirRunsOn({ kind: "machine_login" }, true)).toBe("Not connected");
    expect(runsOnLine({ kind: "account", account: { kind: "person", personId: sam.personId } }, [sam])).toBe("Sam Rivera's subscription.");
    expect(theirRunsOn({ kind: "refused", message: "Connect your Claude to start this order.", fix: "" })).toBe("Nothing to run on");
  });

  it("says where a secret is sealed, sealing only to machines with a box key", () => {
    expect(boxesOf({ devbox: { machineId: "devbox", boxPubKey: "K=" }, old: { machineId: "old" } })).toEqual([{ machineId: "devbox", boxPubKey: "K=" }]);
  });

  it("says plainly that an https endpoint speaks plain http, as an older node words it", () => {
    const at = "2026-12-11T21:22:00.000Z";
    const now = Date.parse(at);
    const failed = (error: string) => testLine({ ok: false, at, machineId: "devbox", error }, now).text;
    const line = failed("https://devbox.tail1234.ts.net:8317/v1 didn't answer: EPROTO: The TLS handshake failed. Does the server speak TLS on this port?.");
    expect(line).toContain("This server doesn't speak https on port 8317. If it's on your own network, try http://devbox.tail1234.ts.net:8317/v1 instead.");
    expect(line).not.toContain("EPROTO");
    // A newer node's own words, and any other failure, are said as they came.
    expect(failed("This server doesn't speak https on port 8317. Try http://devbox.tail1234.ts.net:8317/v1 instead.")).toContain(": This server doesn't speak https on port 8317. Try http://devbox");
    expect(failed("https://api.example didn't answer: ECONNREFUSED")).toContain("https://api.example didn't answer: ECONNREFUSED.");
  });
});
