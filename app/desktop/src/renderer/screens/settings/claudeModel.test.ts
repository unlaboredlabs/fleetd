// Which Claude account work runs on, in words: whose an account is, what a person's radio shows when they never
// chose, where a secret is sealed, and a pause on one account only.
import { describe, expect, it } from "vitest";
import { accountWords, boxesOf, offersHubApi, runsOnLine, theirRunsOn, waitsForKey } from "./claudeModel";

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
});

describe("Runs on, the same rule on every provider's row", () => {
  const me = (over: Partial<{ choice: "subscription" | "hub_api"; mayUseHubApi: boolean }> = {}) => ({ mayUseHubApi: false, runsOn: { kind: "machine_login" as const }, ...over });

  it("shows with a key the person may use, and before any key is saved to those who may use it once it is", () => {
    expect(offersHubApi(me({ mayUseHubApi: true }), true, false, false)).toBe(true);
    // No key saved yet: an admin, or a member while members may use it, still gets the switch.
    expect(offersHubApi(me(), false, false, true)).toBe(true);
    expect(offersHubApi(me(), false, true, false)).toBe(true);
    expect(offersHubApi(me(), false, false, false)).toBe(false);
    // A saved key the person may not use isn't offered, unless they picked it before it was turned off.
    expect(offersHubApi(me(), true, false, false)).toBe(false);
    expect(offersHubApi(me({ choice: "hub_api" }), true, false, false)).toBe(true);
  });

  it("says the work waits for a key only when the key is picked and none is saved", () => {
    expect(waitsForKey(me({ choice: "hub_api" }), false)).toBe(true);
    expect(waitsForKey(me({ choice: "hub_api" }), true)).toBe(false);
    expect(waitsForKey(me({ choice: "subscription" }), false)).toBe(false);
  });
});
