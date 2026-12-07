// A person's own picture over a real hub: it is kept as a project's is
// (a JPEG at most 512 px square), named on the person in hub_info and people_list, readable by anyone on the hub,
// removed again, and forgotten when the person is removed; each change is a people.changed event; only a person's own
// device sets theirs.
import { afterEach, expect, test } from "bun:test";
import { people } from "../src/hub/people/store.ts";
import type { Caller } from "../src/hub/api/registry.ts";
import type { Hub } from "../src/hub/api/hub.ts";
import { tempHome } from "./helpers.ts";
import { png } from "./intake-kit.ts";
import { eventsOf, refusal, testHub } from "./people-kit.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0)) done();
});

function rig() {
  const home = tempHome();
  cleanups.push(home.done);
  const t = testHub({ home: home.dir });
  const owner = t.device(undefined, people(t.hub).list(false)[0]?.personId, "phone");
  return { ...t, owner };
}

type Call = ReturnType<typeof testHub>["call"];

/** A 1200 × 800 photo, left half red and right half blue, uploaded as `who`: its attachment id. */
async function uploadPhoto(call: Call, who: Caller): Promise<string> {
  const photo = await new Bun.Image(png(1200, 800, (x) => (x < 600 ? [230, 20, 20] : [20, 20, 230]))).jpeg().bytes();
  const put = await call<{ attachmentId: string }>(who, "attachment_put", {
    name: "photo",
    mime: "image/jpeg",
    dataB64: Buffer.from(photo).toString("base64"),
  });
  return put.attachmentId;
}

const pictureChanges = (hub: Hub) => eventsOf(hub, "people.changed").filter((e) => e.data?.change === "picture_changed");

type PersonOut = { personId: string; avatar?: string };

test("only a person's own device sets theirs, and a removed person loses it", async () => {
  const { hub, call, agent, device, owner } = rig();

  // An agent's key is no one's: refused, and nothing changes.
  expect((await refusal(call(agent([{ role: "operate", machines: "*" }]), "person_avatar_set", {}))).code).toBe("forbidden");
  expect(pictureChanges(hub)).toEqual([]);

  // A member sets their own, which leaves the owner's initials alone.
  const invite = await call<{ invite: { person: { personId: string } } }>(owner, "invite_create", { name: "Alice" });
  const aliceId = invite.invite.person.personId;
  const alice = device([{ role: "operate", machines: "*" }], aliceId, "Alice's phone");
  await call(alice, "person_avatar_set", { attachmentId: await uploadPhoto(call, alice) });
  const list = await call<{ people: PersonOut[] }>(owner, "people_list");
  expect(list.people[0]?.avatar).toBeUndefined();
  expect(typeof list.people[1]?.avatar).toBe("string");

  // Removed, they keep their name but not their picture.
  await call(owner, "person_remove", { personId: aliceId });
  expect((await refusal(call(owner, "person_avatar_get", { personId: aliceId }))).code).toBe("not_found");
  const all = await call<{ people: PersonOut[] }>(owner, "people_list", { includeRemoved: true });
  const gone = all.people.find((p) => p.personId === aliceId);
  expect(gone).toBeDefined();
  expect(gone?.avatar).toBeUndefined();
});
