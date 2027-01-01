// What a lead's tool result costs in a long chat: who waits is looked up among the running turn's messages only, never
// by looking for an answer to every message the chat holds.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Tx } from "../../src/area.ts";
import { eligible, personWaiting } from "../../src/leads/reply.ts";
import type { Origin } from "../../src/leads/requester.ts";
import { asTeam, project, startTeamPair, stopCluster } from "../harness.ts";
import { turn } from "./turn.ts";

const R = { machineId: "m1", projectId: "p1" };
const PAIRS = 5_000;
const ASKED = `m${2 * PAIRS + 1}`;
let world: Awaited<ReturnType<typeof startTeamPair>>;

beforeAll(async () => {
  world = await startTeamPair({ clock: { now: () => Date.UTC(2031, 4, 6) } });
  const { db, a } = world;
  await project(db, a, "m1", "p1", "Ship it");
  // Answered pairs, then one question nobody answered.
  await asTeam(db, a, (tx) => tx`insert into chat_messages (machine_id, project_id, n, seq, created_ms, data)
    select 'm1', 'p1', i, i, i, jsonb_build_object('messageId', 'm' || i, 'author', case when i % 2 = 1 then 'human' else 'lead' end, 'text', 'Ready', 'createdAt', '2026-01-01T00:00:00.000Z')
      || case when i % 2 = 0 then jsonb_build_object('addressed', jsonb_build_array('m' || (i - 1))) else '{}'::jsonb end
    from generate_series(1, ${2 * PAIRS + 1}::int) i`);
  await db.admin`analyze chat_messages`;
});
afterAll(() => stopCluster(world.db, world.one, world.two));

const origins: [string, Origin][] = [
  ["an ordinary turn", { kind: "chat", messageIds: [ASKED] }],
  ["a restarted lead's first turn", { kind: "unknown", sent: [ASKED] }],
];
test.each(origins)("%s finds who waits among thousands of answered messages at once", async (_name, origin) => {
  const { db, a, one } = world;
  const threadId = "th-lead";
  await asTeam(db, a, (tx) => turn(tx as Tx, R, threadId, origin));
  const caller = { projectRef: R, by: "lead:m1/p1", agent: { kind: "lead" }, threadId, via: "m1" } as never;
  // Far under the 5 s the whole chat took, far over what a busy machine adds.
  const bounded = <T>(work: (tx: Tx) => Promise<T>) => one.service.db.transaction(a, async (tx) => (await tx`set local statement_timeout = '1s'`, await work(tx)));
  expect((await bounded((tx) => eligible(tx, R, threadId, "m1", true)))?.ids).toEqual([ASKED]);
  const hint = await personWaiting(one.service, a, caller);
  if (origin.kind === "chat") expect(hint).toContain(`[${ASKED}]`);
  // Said once per message, whichever turn it waits in.
  else expect(hint).toBeUndefined();
});
