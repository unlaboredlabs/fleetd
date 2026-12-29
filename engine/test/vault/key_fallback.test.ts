import { afterAll, beforeAll, expect, test } from "bun:test";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { setThreadAccountKey } from "../../src/vault/claude_accounts.ts";
import { recordKeyFallback } from "../../src/vault/key_fallback.ts";
import { type TestDb, team, stopCluster, startOne } from "../harness.ts";
import { clock, NOW } from "../link/fixtures.ts";

const DAY = 24 * 3_600_000;
const BO = "p_bobbbbbb";

let db: TestDb;
let one: Instance;
let acme: string;

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one } = await startOne({ clock }));
  acme = await team(db, "acme");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${acme}, 'p_adaaaaaa', 'Ada', 'owner', 0), (${acme}, ${BO}, 'Bo', 'member', 0)`;
  // The workspace's Claude and Google keys, held on devbox and on no other machine.
  await db.admin`insert into claude_accounts (team_id, account, data) values (${acme}, 'hub', '{"sealedOn":[{"machineId":"devbox"}]}'), (${acme}, 'gemini', '{"sealedOn":[{"machineId":"devbox"}]}')`;
});
afterAll(() => stopCluster(db, one));

const tx = <T>(f: (t: Tx) => Promise<T>) => one.service.db.transaction(acme, f);
/** Records it as the executor does, with the clock at `at`. */
async function record(threadId: string, provider: string | undefined, at: number, machineId = "devbox"): Promise<void> {
  clock.at = at;
  try {
    await tx((t) => recordKeyFallback(t, clock, machineId, provider === undefined ? { sessionId: threadId, projectId: "b1" } : moved(threadId, provider, at)));
  } finally {
    clock.at = NOW;
  }
}
const iso = (ms: number) => new Date(ms).toISOString();
const moved = (threadId: string, provider: string, at: number) => ({ sessionId: threadId, projectId: "b1", keyFallback: { provider, personId: BO, at: iso(at) } });

const accountOf = async (threadId: string) =>
  (await db.admin<{ account: string }[]>`select account from thread_accounts where team_id = ${acme} and thread_id = ${threadId}`)[0]?.account;
const events = async () =>
  db.admin<{ summary: string; thread: string; data: unknown }[]>`
    select data ->> 'summary' as summary, data ->> 'threadId' as thread, data -> 'data' as data from events where team_id = ${acme} and type = 'usage.key_fallback' order by seq`;

test("a move to the key is recorded once: the thread's account moves to the provider's key, and one event says so", async () => {
  await tx((t) => setThreadAccountKey(t, "devbox", "th-claude", BO));
  await tx((t) => setThreadAccountKey(t, "devbox", "th-google", `google:${BO}`));
  // A node sends the summary again with each update: only the first moves anything.
  await record("th-google", "google", NOW - 2 * DAY);
  for (let i = 0; i < 3; i++) await record("th-claude", "claude", NOW - DAY);
  // A session that didn't move records nothing.
  await record("th-plan", undefined, NOW);

  expect([await accountOf("th-claude"), await accountOf("th-google"), await accountOf("th-plan")]).toEqual(["hub", "google:hub", undefined]);
  expect(await events()).toEqual([
    {
      summary: "Ran on the workspace key: Bo's Google plan hit its limit.",
      thread: "th-google",
      data: { personId: BO, provider: "google", text: "Ran on the workspace key: Bo's Google plan hit its limit." },
    },
    {
      summary: "Ran on the workspace key: Bo's Claude plan hit its limit.",
      thread: "th-claude",
      data: { personId: BO, provider: "claude", text: "Ran on the workspace key: Bo's Claude plan hit its limit." },
    },
  ]);
});

test("on a team's own machine a thread moves to the key only where the machine holds the key, and only from the named person's own sign-in", async () => {
  const before = (await events()).length;
  // On a machine that doesn't hold the key; on one that does, a thread on another person's sign-in and one on the
  // machine's own login.
  await tx((t) => setThreadAccountKey(t, "devbox-two", "th-elsewhere", BO));
  await tx((t) => setThreadAccountKey(t, "devbox", "th-ada", "p_adaaaaaa"));
  await record("th-elsewhere", "claude", NOW, "devbox-two");
  await record("th-ada", "claude", NOW);
  await record("th-own", "claude", NOW);

  expect([await accountOf("th-elsewhere"), await accountOf("th-ada"), await accountOf("th-own")]).toEqual([BO, "p_adaaaaaa", undefined]);
  expect(await events()).toHaveLength(before);

  // The person's second sign-in is theirs too. On fleetd's computers the move is the service's own.
  await tx((t) => setThreadAccountKey(t, "devbox", "th-second", `${BO}.${"f".repeat(32)}`));
  await tx((t) => setThreadAccountKey(t, RUNNER_ID, "th-hosted", BO));
  await record("th-second", "claude", NOW);
  await record("th-hosted", "claude", NOW, RUNNER_ID);
  expect([await accountOf("th-second"), await accountOf("th-hosted")]).toEqual(["hub", "hub"]);
  expect(await events()).toHaveLength(before + 2);
});
