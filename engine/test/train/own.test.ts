// Changes without a pull request on Postgres. A branch keeps its number until it lands.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { ownNumber } from "fleetd/shared/git_host";
import { connect, type Db, type Tx } from "../../src/db.ts";
import * as own from "../../src/train/own.ts";
import { database, team, type TestDb, whole } from "../harness.ts";

let db: TestDb;
let service: Db;
let teamId: string;
let elsewhere: string;
const at = <T>(work: (tx: Tx) => Promise<T>, id = teamId) => whole(service, id, work);
const given = (branch: string, more: Partial<own.OwnChange> = {}) => ({ repo: "Acme/Shop", branch, base: "main", title: "Cart", body: "Adds it.", draft: false, ...more });
const handIn = (branch: string, more: Partial<own.OwnChange> = {}, id = teamId) => at((tx) => own.handIn(tx, given(branch, more), 5), id);

beforeAll(async () => {
  db = await database();
  service = connect(db.pooledUrl, { max: 4, prepare: true });
  [teamId, elsewhere] = [await team(db, "a"), await team(db, "b")];
});
afterAll(async () => {
  await service?.close();
  await db?.drop();
});

test("each repo counts its own, a branch has one open change, and no team sees another's", async () => {
  const first = await handIn("one");
  expect(first).toEqual({ made: true, change: { repo: "acme/shop", number: ownNumber(1), branch: "one", base: "main", title: "Cart", body: "Adds it.", draft: false, labels: [], tried: [], createdMs: 5 } });
  expect((await handIn("two", { taskId: "T7" })).change).toMatchObject({ number: ownNumber(2), taskId: "T7" });
  expect((await handIn("one", { repo: "acme/api" })).change.number).toBe(ownNumber(1));
  // Handed in again, by the same agent or another: the same change, as it is said now.
  expect(await handIn("one", { title: "The cart", draft: true })).toMatchObject({ made: false, change: { number: ownNumber(1), title: "The cart", draft: true } });
  const both = await Promise.all([handIn("three"), handIn("three")]);
  expect(both.map((x) => x.made).sort()).toEqual([false, true]);
  expect(both[0]!.change.number).toBe(both[1]!.change.number);
  expect((await at((tx) => own.open(tx, "acme/shop"))).map((c) => c.branch)).toEqual(["three", "two", "one"]);
  expect(await at((tx) => own.open(tx, "acme/shop"), elsewhere)).toEqual([]);
  expect((await handIn("one", {}, elsewhere)).change.number).toBe(ownNumber(1));
});

test("main is asked to move only to the commit made for an open change nothing holds, which is written down first", async () => {
  const { number } = (await handIn("land")).change;
  const [sha, next] = ["a".repeat(40), "b".repeat(40)];
  await at((tx) => own.pushed(tx, "acme/shop", number, "t"));
  const made = (to: string) => at((tx) => own.landing(tx, "acme/shop", number, "main", { sha: to, tip: "t", base: "m" }));
  const trying = (to: string) => at((tx) => own.trying(tx, "acme/shop", number, to, ["hold"]));
  expect(await trying(sha)).toBeUndefined();
  await made(sha);
  await at((tx) => own.label(tx, "acme/shop", number, "hold", true));
  expect(await trying(sha)).toBeUndefined();
  await at((tx) => own.label(tx, "acme/shop", number, "hold", false));
  await at((tx) => own.edit(tx, "acme/shop", number, { draft: true }));
  expect(await trying(sha)).toBeUndefined();
  await at((tx) => own.edit(tx, "acme/shop", number, { draft: false }));
  expect((await trying(sha))?.tried).toEqual([sha]);
  expect((await trying(sha))?.tried).toEqual([sha]);
  // Main moved meanwhile: another commit is made, and the first one is still remembered.
  await made(next);
  expect(await trying(sha)).toBeUndefined();
  expect((await trying(next))?.tried).toEqual([sha, next]);
  await at((tx) => own.landed(tx, "acme/shop", number, next, 7));
  await at((tx) => own.landed(tx, "acme/shop", number, sha, 8));
  expect(await at((tx) => own.get(tx, "acme/shop", number))).toMatchObject({ landedSha: next, closedMs: 7, landing: { sha: next, tip: "t", base: "m" } });
  expect(await trying(next)).toBeUndefined();
});

test("without prepared statements a hold still blocks landing until released", async () => {
  const { repo, number } = (await handIn("unprepared")).change;
  const made = { sha: "a".repeat(40), tip: "t", base: "m" };
  const unprepared = connect(db.pooledUrl, { max: 1, prepare: false });
  try {
    await whole(unprepared, teamId, async (tx) => {
      await own.pushed(tx, repo, number, made.tip);
      await own.landing(tx, repo, number, "main", made);
      await own.label(tx, repo, number, "hold", true);
      expect(await own.trying(tx, repo, number, made.sha, ["wip", "hold"])).toBeUndefined();
      await own.label(tx, repo, number, "hold", false);
      expect((await own.trying(tx, repo, number, made.sha, ["hold"]))?.tried).toEqual([made.sha]);
      expect((await own.trying(tx, repo, number, made.sha, []))?.tried).toEqual([made.sha]);
    });
  } finally {
    await unprepared.close();
  }
});

test("a new commit on the branch forgets the one made of the last, and the same one again changes nothing", async () => {
  const { number } = (await handIn("again")).change;
  const sha = "c".repeat(40);
  const pushed = (tip: string) => at((tx) => own.pushed(tx, "acme/shop", number, tip));
  await pushed("t1");
  await at((tx) => own.landing(tx, "acme/shop", number, "main", { sha, tip: "t1", base: "m" }));
  await pushed("t1");
  expect((await at((tx) => own.get(tx, "acme/shop", number)))?.landing?.sha).toBe(sha);
  await pushed("t2");
  const now = await at((tx) => own.get(tx, "acme/shop", number));
  expect([now?.tip, now?.landing]).toEqual(["t2", undefined]);
  expect(await at((tx) => own.trying(tx, "acme/shop", number, sha, []))).toBeUndefined();
});

test("resubmitting a withdrawn branch keeps its number and hold, but needs a fresh landing commit", async () => {
  const { number, repo } = (await handIn("withdrawn")).change;
  const made = { sha: "a".repeat(40), tip: "t", base: "m" };
  await at(async (tx) => {
    await own.pushed(tx, repo, number, made.tip);
    await own.landing(tx, repo, number, "main", made);
    await own.trying(tx, repo, number, made.sha, []);
    await own.label(tx, repo, number, "hold", true);
    await own.withdraw(tx, repo, number, 9);
  });
  await expect(at((tx) => own.edit(tx, repo, number, { title: "x" }))).rejects.toThrow("no open change");
  for (const again of await Promise.all([handIn("withdrawn"), handIn("withdrawn")])) {
    expect(again).toMatchObject({ made: false, change: { number, labels: ["hold"], tried: [made.sha] } });
    expect(again.change.closedMs).toBeUndefined();
    expect(again.change.landing).toBeUndefined();
  }
  expect(await at((tx) => own.trying(tx, repo, number, made.sha, []))).toBeUndefined();
  // Git confirms that the earlier attempt did land. Reusing the branch now starts a new change.
  await at((tx) => own.landed(tx, repo, number, made.sha, 10));
  const next = await handIn("withdrawn");
  expect(next.made).toBe(true);
  expect(next.change.number).not.toBe(number);
  expect((await at((tx) => own.from(tx, repo, "withdrawn"))).map((c) => [c.number, c.closedMs])).toEqual([[next.change.number, undefined], [number, 10]]);
});

test("a retarget or a push invalidates a landing even if its preparation finishes late", async () => {
  const { number, repo } = (await handIn("retarget")).change;
  const made = { sha: "a".repeat(40), tip: "t", base: "m" };
  await at((tx) => own.pushed(tx, repo, number, made.tip));
  await at((tx) => own.landing(tx, repo, number, "main", made));
  await at(async tx => {
    const change = await own.trying(tx, repo, number, made.sha, []);
    await own.advancing(tx, change!, "advance:unknown", 6);
  });
  await expect(at(tx => own.edit(tx, repo, number, { base: "next" }))).rejects.toThrow("confirmation");
  expect(await at(tx => own.get(tx, repo, number))).toMatchObject({ base: "main", tried: [made.sha] });
  await at(tx => own.refused(tx, repo, number, "advance:unknown"));
  const moved = await at((tx) => own.edit(tx, repo, number, { base: "next" }));
  expect(moved.tip).toBeUndefined();
  expect(moved.tried).toEqual([]);
  expect(await at((tx) => own.trying(tx, repo, number, made.sha, []))).toBeUndefined();
  await expect(at((tx) => own.landing(tx, repo, number, "main", made))).rejects.toThrow("changed or closed");
  await at((tx) => own.pushed(tx, repo, number, "new"));
  await expect(at((tx) => own.landing(tx, repo, number, "next", made))).rejects.toThrow("changed or closed");
  expect(await at((tx) => own.trying(tx, repo, number, made.sha, []))).toBeUndefined();
});
