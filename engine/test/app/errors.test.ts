import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import type { AppErrorReport } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import * as plugs from "../../src/plugs.ts";
import { BASE_DOMAIN, database, instance, key, mcpClient, type TestDb, team, stopCluster } from "../harness.ts";
import { standIn } from "../stand_in.ts";

let now = Date.UTC(2026, 10, 26, 19, 30);
const clock = { now: () => now };
type Refused = { refused: { code: string; message: string } };

const report = (over: Partial<AppErrorReport> = {}): AppErrorReport => ({
  at: "2026-11-26T19:18:20.000Z",
  build: "115",
  fatal: false,
  message: "TypeError: undefined is not a function",
  platform: "ios",
  stack: "TypeError: undefined is not a function\n    at Chats (index.bundle:1:2345)\n\n    in SwipingChat",
  wide: false,
  window: "466x678",
  screen: "Chats",
  update: "0f3a11c2-update",
  os: "27.1",
  device: "iPhone19,4",
  ...over,
});

let db: TestDb;
let one: Instance;
let a: string;
let botKey: string;

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  botKey = await key(db, a, "bot", { role: "admin" });
  one = await instance(db, "one", { clock });
  standIn(plugs, "errorReporter", async (tx, nowMs) => {
    const [at] = await tx<{ team: string }[]>`select current_setting('fleetd.team') as team`;
    const { account, paysUntil } = behind.get(at!.team) ?? { account: null, paysUntil: 0 };
    return { ...(account === null ? {} : { account }), pays: paysUntil > nowMs };
  });
});
afterAll(async () => {
  mock.restore();
  await stopCluster(db, one);
});

const rows = (teamId: string) =>
  db.admin<Record<string, unknown>[]>`select at_ms, from_name, fatal, message, stack, screen, wide, window_size, build, update_id, platform, os, device, reported_at
    from app_errors where team_id = ${teamId} order by n`;

test("an agent key of the team is refused: the errors come from a person's phone", async () => {
  const bot = await mcpClient([one.httpPort], "a", botKey);
  const out = await bot.call<Refused>("app_error_report", { errors: [report()] });
  expect(out.refused.code).toBe("forbidden");
  expect(await rows(a)).toEqual([]);
});

// ── The totals across teams (/phone-errors) ──────────────────────────────────────────────────────────────────────

const DAY = 24 * 3_600_000;
let made = 0;
/** The account behind each workspace, and until when its plan runs. */
const behind = new Map<string, { account: string | null; paysUntil: number }>();
/** A workspace `account` made `ageDays` ago, with a plan when it pays, and its owner's phone. */
async function workspace(account: string | null, ageDays: number, pays = false) {
  const name = `w${++made}`;
  const id = await team(db, name);
  await db.admin`update teams set created_at = ${new Date(now - ageDays * DAY)} where team_id = ${id}`;
  behind.set(id, { account, paysUntil: pays ? now + 30 * DAY : 0 });
  const phone = await mcpClient([one.httpPort], name, await key(db, id, "phone", { role: "admin", human: true }));
  return { id, send: (update: string, ...kinds: ("fatal" | "caught")[]) => phone.call<{ kept: number }>("app_error_report", { errors: kinds.map((k) => report({ update, fatal: k === "fatal" })) }) };
}
const totals = async (update: string) => {
  const answer = (await (await fetch(`http://127.0.0.1:${one.httpPort}/phone-errors`, { headers: { Host: `a.${BASE_DOMAIN}` } })).json()) as { updates: { id: string; fatal: number; caught: number }[] };
  const [row] = await db.admin<{ fatal_teams: string; caught_teams: string }[]>`select fatal_teams, caught_teams from app_error_totals where update_id = ${update}`;
  return { shown: answer.updates.find((u) => u.id === update), fatal: Number(row?.fatal_teams ?? 0), caught: Number(row?.caught_teams ?? 0) };
};
const UPDATE = (n: number) => `0f3a11c2-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("the workspaces of one account are one in an update's totals, for fatal and caught reports alike", async () => {
  const update = UPDATE(1);
  // Three workspaces one person made, each old enough to count: together one team that sent a fatal, one a caught.
  const theirs = [await workspace("user_one", 30), await workspace("user_one", 30), await workspace("user_one", 30)];
  for (const w of theirs) expect(await w.send(update, "fatal", "caught")).toEqual({ kept: 2 });
  expect(await totals(update)).toEqual({ shown: { id: update, firstAt: now, fatal: 0, caught: 1 } as never, fatal: 1, caught: 1 });
  // The reports themselves are each workspace's own, kept whether counted or not.
  for (const w of theirs) expect((await rows(w.id)).length).toBe(2);
  // Two more accounts' workspaces, and one made by no account: each its own, and the fatal count shows from three.
  await (await workspace("user_two", 30)).send(update, "fatal");
  expect((await totals(update)).shown).toMatchObject({ fatal: 0, caught: 1 });
  await (await workspace(null, 30)).send(update, "fatal", "caught");
  expect(await totals(update)).toMatchObject({ shown: { fatal: 3, caught: 2 }, fatal: 3, caught: 2 });
  // An account's second workspace adds the kind its first didn't send, once.
  const second = await workspace("user_two", 30);
  await second.send(update, "fatal", "caught");
  await second.send(update, "caught");
  expect(await totals(update)).toMatchObject({ fatal: 3, caught: 3 });
  // Nothing of who they were is kept beside the update: a hash each.
  const kept = await db.admin<{ account: string }[]>`select account from app_error_accounts where update_id = ${update}`;
  expect(kept.map((k) => /^[0-9a-f]{64}$/.test(k.account))).toEqual([true, true, true]);
});

test("a workspace adds to an update's totals only when it pays or is more than 7 days old", async () => {
  const update = UPDATE(2);
  // Three new workspaces of three accounts, none paying: nothing counted, fatal or caught.
  for (const account of ["user_a", "user_b", "user_c"]) expect(await (await workspace(account, 6)).send(update, "fatal", "caught")).toEqual({ kept: 2 });
  expect(await totals(update)).toEqual({ shown: undefined, fatal: 0, caught: 0 });
  // A new one that pays counts, and so does one past its seventh day.
  await (await workspace("user_d", 0, true)).send(update, "fatal", "caught");
  await (await workspace("user_e", 8)).send(update, "fatal", "caught");
  expect(await totals(update)).toMatchObject({ fatal: 2, caught: 2 });
  // A plan that ran out is no plan.
  const lapsed = await workspace("user_f", 1, true);
  behind.set(lapsed.id, { account: "user_f", paysUntil: now - 1 });
  await lapsed.send(update, "fatal", "caught");
  expect(await totals(update)).toMatchObject({ shown: { fatal: 0, caught: 2 }, fatal: 2, caught: 2 });
});
