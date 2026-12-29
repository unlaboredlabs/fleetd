// What wakes each follower of the event log, and how its looks take turns: the same for all four (src/follower.ts).
import { afterEach, expect, spyOn, test } from "bun:test";
import { THREAD_EVENTS } from "fleetd/hub/approvals/permissions";
import type { Service } from "../src/area.ts";
import * as chat from "../src/chat/follow.ts";
import * as leads from "../src/leads/follow.ts";
import * as work from "../src/tasks/work/follow.ts";
import * as vault from "../src/vault/loops.ts";

const FOLLOWERS = {
  chat: { ...chat, followed: ["agents.cap", "write.expired", "write.waiting", "write.delivered", "machine.linked", "machine.online", "machine.degraded", "project.removed", "browser.session", "workstream.done", "workstream.state", ...THREAD_EVENTS] },
  leads: { ...leads, followed: ["lead.started", "thread.started", "thread.failed", "thread.usage_limited", "thread.interrupted", "thread.completed", "project.removed", "machine.online", "machine.linked", "machine.offline", "usage.resumed", "write.expired", "write.delivered"] },
  vault: { ...vault, followed: ["machine.online"] },
  work: { ...work, followed: ["machine.online", "machine.linked", "project.added"] },
};

/** An instance whose every look is counted, then ends as `look` does. */
function instance(look: (n: number) => Promise<unknown> = async () => undefined) {
  const teams: string[] = [];
  const service = { db: { transaction: (team: string) => look(teams.push(team)) } } as unknown as Service;
  return { service, teams };
}

const said = spyOn(console, "error").mockImplementation(() => {});
afterEach(() => void said.mockClear());

for (const [name, { wake, check, followed }] of Object.entries(FOLLOWERS)) {
  test(`${name}: a notice of a followed event, or of unknown ones, makes it look; any other, or one of no team, doesn't`, () => {
    const { service, teams } = instance();
    wake(service, undefined);
    wake(service, "none", new Set());
    wake(service, "none", new Set(["task.queued", "chat.message"]));
    expect(teams).toEqual([]);
    for (const type of followed) wake(service, type, new Set(["task.queued", type]));
    wake(service, "unknown");
    expect(teams).toEqual([...followed, "unknown"]);
  });

  test(`${name}: notices during a look make it look once more, and another team's look doesn't wait`, async () => {
    const first = Promise.withResolvers<void>();
    const { service, teams } = instance((n) => (n === 1 ? first.promise : Promise.resolve()));
    const done = check(service, "a");
    wake(service, "a", new Set(followed));
    wake(service, "a");
    await check(service, "b");
    expect(teams).toEqual(["a", "b"]);
    first.resolve();
    await done;
    expect(teams).toEqual(["a", "b", "a"]);
    await check(service, "a");
    expect(teams).toHaveLength(4);
  });

  test(`${name}: a look that fails is logged, never thrown, and the next notice looks again`, async () => {
    const { service, teams } = instance((n) => (n === 1 ? Promise.reject(new Error("the database is away")) : Promise.resolve()));
    await check(service, "a");
    expect(said.mock.calls).toEqual([[`${name}: following the events failed: ${name === "work" ? "Error: " : ""}the database is away`]]);
    wake(service, "a");
    expect(teams).toEqual(["a", "a"]);
  });
}

test("a notice during a look that fails: chat, leads and vault look again at once, work at the next notice", async () => {
  for (const [name, { check }] of Object.entries(FOLLOWERS)) {
    const first = Promise.withResolvers<void>();
    const { service, teams } = instance((n) => (n === 1 ? first.promise : Promise.resolve()));
    const done = check(service, "a");
    void check(service, "a");
    first.reject(new Error("the database is away"));
    await done;
    expect([name, teams.length]).toEqual([name, name === "work" ? 1 : 2]);
  }
});

test("work: a look that took a full batch looks again until one didn't", async () => {
  const { service, teams } = instance(async (n) => n < 3);
  await work.check(service, "a");
  expect(teams).toHaveLength(3);
});
