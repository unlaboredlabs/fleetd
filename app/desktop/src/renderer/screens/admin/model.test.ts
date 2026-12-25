import { describe, expect, it } from "vitest";
import type { AgentKeyInfo, Invite, Person } from "../../../shared/contracts";
import { removeLine } from "./machines";
import { administers, peopleRows } from "./model";

const AT = "2026-10-19T10:00:00.000Z";
const person = (personId: string, name: string, role: Person["role"]): Person => ({ personId, name, role, createdAt: AT });
const sam = person("p_aaaaaaaa", "Sam", "owner");
const alice = person("p_bbbbbbbb", "Alice", "admin");
const bob = person("p_cccccccc", "Bob", "member");
const dana = person("p_dddddddd", "Dana", "member");
const device = (keyId: string, name: string, p: Person): AgentKeyInfo => ({
  keyId,
  name,
  prefix: keyId,
  kind: "human",
  grants: [{ role: "admin", machines: "*" }],
  createdAt: AT,
  person: { personId: p.personId, name: p.name },
});
const invite = (inviteId: string, p: Person, state: Invite["state"], createdAt = AT): Invite => ({
  inviteId,
  person: { personId: p.personId, name: p.name },
  state,
  createdAt,
  expiresAt: "2026-10-26T10:00:00.000Z",
});
const list = {
  people: [sam, alice, bob, dana, { ...person("p_eeeeeeee", "Gone", "member"), removedAt: AT }],
  devices: [device("k1", "MacBook", sam), device("k2", "Pixel", sam), device("k3", "ThinkPad", alice), device("k4", "iMac", bob)],
  invites: [invite("inv_aaaaaaaa", dana, "open")],
};

describe("who sees Administration", () => {
  it("is an owner or admin whose device isn't capped below admin", () => {
    expect(administers({ me: sam, admin: true })).toBe(true);
    expect(administers({ me: alice, admin: true })).toBe(true);
    expect(administers({ me: bob, admin: false })).toBe(false);
    // An admin's read-only wall display.
    expect(administers({ me: alice, admin: false })).toBe(false);
  });

  it("falls back to the key's own admin grant on a hub from before people, to yes on one too old to say, and to no until hub_info answers", () => {
    expect(administers({ admin: true })).toBe(true);
    expect(administers({ admin: false })).toBe(false);
    expect(administers({})).toBe(true);
    expect(administers(undefined)).toBe(false);
  });
});

describe("People's rows", () => {

  it("lets an owner set any role and remove anyone but themselves", () => {
    const rows = peopleRows(list, sam);
    expect(rows[0]).toMatchObject({ roles: [], removable: false });
    expect(rows[1]).toMatchObject({ roles: ["owner", "admin", "member"], removable: true });
    expect(rows[2]).toMatchObject({ roles: ["owner", "admin", "member"], removable: true });
  });

  it("never lets an admin change or remove an owner, or make one", () => {
    const rows = peopleRows(list, alice);
    expect(rows[0]).toMatchObject({ roles: [], removable: false, why: "Only an owner changes an owner." });
    expect(rows[1]).toMatchObject({ roles: [], removable: false, you: true });
    expect(rows[2]).toMatchObject({ roles: ["admin", "member"], removable: true });
  });

  it("offers a member nothing", () => {
    for (const row of peopleRows(list, bob)) expect(row).toMatchObject({ roles: [], removable: false });
  });
});

describe("what removing a machine says", () => {
  it("names the work agents hadn't pushed beside the folders on the cloud", () => {
    expect(removeLine("laptop", undefined, true)).toContain("their folders, and work agents there haven't pushed, stay on laptop.");
  });
});
