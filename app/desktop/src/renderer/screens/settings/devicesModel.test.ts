import { describe, expect, it } from "vitest";
import type { AgentKeyInfo } from "../../../shared/contracts";
import { yourDevices } from "./devicesModel";

const key = (keyId: string, personId?: string, revokedAt?: string): AgentKeyInfo => ({
  keyId,
  name: keyId,
  prefix: keyId,
  kind: "human",
  grants: [],
  createdAt: "2026-10-19T10:00:00.000Z",
  ...(personId === undefined ? {} : { person: { personId, name: personId } }),
  ...(revokedAt === undefined ? {} : { revokedAt }),
});

describe("your devices", () => {
  it("are the caller's own, not revoked; none for a key with no person", () => {
    const devices = [key("a", "p_me"), key("b", "p_other"), key("c", "p_me", "2026-10-19T11:00:00.000Z"), key("d")];
    expect(yourDevices({ people: [], devices, invites: [], me: "p_me" }).map((d) => d.keyId)).toEqual(["a"]);
    expect(yourDevices({ people: [], devices, invites: [] })).toEqual([]);
    expect(yourDevices(undefined)).toEqual([]);
  });
});
