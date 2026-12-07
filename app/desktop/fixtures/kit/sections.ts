
import type { Fixture } from "./fixture.ts";
import type { JsonObject } from "./json.ts";

/**
 * Your devices' read (Settings › Hubs & devices), where a fixture hasn't answered it: Sam alone, signed in on this
 * app and on a phone.
 */
export const yourDevices = (f: Fixture): void => {
  if (f.output("people_list") !== undefined) return;
  const me = { personId: "p_aaaaaaaa", name: "Sam" };
  const device = (keyId: string, name: string, lastUsedAt: string): JsonObject => ({
    keyId,
    name,
    prefix: keyId.slice(0, 10),
    kind: "human",
    grants: [{ role: "admin", machines: "*" }],
    createdAt: "2026-09-01T08:00:00.000Z",
    lastUsedAt,
    person: me,
  });
  f.answer("people_list", undefined, {
    people: [{ ...me, role: "owner", createdAt: "2026-09-01T08:00:00.000Z" }],
    devices: [device("fld_samaaa", "Sam's MacBook", "2026-10-19T10:21:00.000Z"), device("fld_sambbb", "Sam's phone", "2026-10-18T19:02:00.000Z")],
    invites: [],
    me: me.personId,
    thisDevice: "fld_samaaa",
  });
};
