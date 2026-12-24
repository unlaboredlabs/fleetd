// `fleetd people remove` takes the app's way (hub/people/leave.ts): the person's devices are signed out, their Claude
// subscription forgotten, and a question waiting on them in a chat waits on the owner, as person_remove does.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { peopleCommand } from "../../src/cli/people.ts";
import { Hub } from "../../src/hub/api/hub.ts";
import { chat } from "../../src/hub/chat/index.ts";
import { accounts } from "../../src/hub/claude_accounts/tools.ts";
import { people } from "../../src/hub/people/store.ts";
import { HubDb } from "../../src/hub/store/db.ts";
import { events } from "../../src/hub/store/events.ts";
import { seedHubDb, tempHome } from "../helpers.ts";

test("people remove hands what waited on them to the owner and forgets their subscription, as the app does", async () => {
  const tmp = tempHome();
  try {
    const home = seedHubDb(join(tmp.dir, "hub"));
    const open = () => new Hub({ home, listen: { host: "127.0.0.1", port: 4790 } }, HubDb.open(home), { now: () => Date.now() });
    const before = open();
    const owner = people(before).ensureOwner();
    const dana = people(before).create("Dana Park", "member");
    const r = { machineId: "devbox", projectId: "p1" };
    const question = chat(before).add(r, { author: "lead", text: "Resize them on upload, or lazy-load them?", for: { personId: dana.personId, name: dana.name } }).message;
    accounts(before).putSubscription(dana.personId, { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], connectedAt: "2026-11-08T10:00:00.000Z" });
    before.db.conn.close();

    const out = await peopleCommand(["remove", dana.personId], home);
    expect(out).toMatchObject({ code: 0 });

    const after = open();
    const messages = chat(after).page(r, undefined, undefined, 50).messages;
    expect(messages.find((m) => m.messageId === question.messageId)?.for).toEqual({ personId: owner.personId, name: owner.name });
    expect(messages.filter((m) => m.author === "system")).toEqual([]);
    const acts = events(after).page(0).events.filter((e) => e.type === "chat.activity");
    expect(acts.at(-1)?.data).toMatchObject({ kind: "info", label: expect.stringContaining("Dana Park") });
    expect(accounts(after).subscription(dana.personId)).toBeUndefined();
    expect(people(after).get(dana.personId)?.removedAt).toBeDefined();
    // Gone already: said, not removed twice.
    expect(await peopleCommand(["remove", dana.personId], home)).toMatchObject({ code: 1 });
    after.db.conn.close();
  } finally {
    tmp.done();
  }
});

test("people role and people remove keep the only owner who can get in, until another owner has a device", async () => {
  const tmp = tempHome();
  try {
    const home = seedHubDb(join(tmp.dir, "hub"));
    const open = () => new Hub({ home, listen: { host: "127.0.0.1", port: 4790 } }, HubDb.open(home), { now: () => Date.now() });
    const before = open();
    const owner = people(before).ensureOwner();
    before.auth.keys.createKeyFor("desk", [{ role: "admin", machines: "*" }], "human", owner.personId);
    const hal = people(before).create("Hal", "owner");
    before.db.conn.close();

    expect(await peopleCommand(["role", owner.personId, "admin"], home)).toMatchObject({ code: 1, stderr: `fleetd: ${owner.name} is the workspace's only owner: make someone who has joined an owner first\n` });
    expect(await peopleCommand(["remove", owner.personId], home)).toMatchObject({ code: 1, stderr: `fleetd: ${owner.name} is the workspace's only owner\n` });

    const paired = open();
    paired.auth.keys.createKeyFor("laptop", [{ role: "admin", machines: "*" }], "human", hal.personId);
    paired.db.conn.close();
    expect(await peopleCommand(["role", owner.personId, "admin"], home)).toMatchObject({ code: 0 });
    const after = open();
    expect(people(after).list(false).map((p) => [p.name, p.role])).toEqual([[owner.name, "admin"], ["Hal", "owner"]]);
    after.db.conn.close();
  } finally {
    tmp.done();
  }
});
