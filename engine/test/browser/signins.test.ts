// A bot's saved browser sign-ins (src/browser/signins.ts), through two instances on one database: a session's save
// (`browser_signins_put`, sealed to the team's box key) merges into its bot's set per cookie, newest wins, and two at
// once both land; the next session's `browser_signins_get` hands the set sealed to the machine hosting it alone, on
// any machine; another bot never sees it; "Forget browser sign-ins" wipes it and drops a save from a session that
// began before; no value is in a row in the clear, an answer or a log line.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { SavedCookie, SavedSignins } from "fleetd/shared/signins";
import type { Instance } from "../../src/instance.ts";
import { OPS } from "../../src/leads/calls.ts";
import { keptOf } from "../../src/browser/signins.ts";
import { database, key, mcpClient, project, type TestDb, team, startTeamPair, stopCluster } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let owner: Awaited<ReturnType<typeof mcpClient>>;
let hubBox: string;
/** Each machine's own box secret: only its node opens what is sealed to it. */
const own = new Uint8Array(randomBytes(32));
const runner = new Uint8Array(randomBytes(32));
const P1 = { machineId: "m1", projectId: "p1" };
const P2 = { machineId: "m1", projectId: "p2" };
// Made-up values, long and distinctive enough that finding one anywhere is a leak.
const SID = "made-up-session-cookie-3f9a0c71be52";
const SID_NEWER = "made-up-session-cookie-again-77d1e0aa";
const PREF = "made-up-pref-cookie-c2b8e4019f";
const TOKEN = "made-up-local-storage-token-5e6d7c8b";
const said: string[] = [];
const log = { warn: console.warn, log: console.log };

const caller = (projectRef = P1, via = projectRef.machineId, kind: "lead" | "person" | "memory_refresh" = "lead"): LeadCaller => ({
  projectRef,
  by: `lead:${projectRef.machineId}/${projectRef.projectId}`,
  agent: { kind } as LeadCaller["agent"],
  via,
});
const cookie = (name: string, value: string, at: number): SavedCookie => ({ name, value, domain: ".app.example", path: "/", expires: -1, httpOnly: true, secure: true, at });
const set = (cookies: SavedCookie[], origins: SavedSignins["origins"] = []): SavedSignins => ({ v: 1, cookies, gone: [], origins });
const sealedTo = (box: string, v: unknown) => Buffer.from(sealBox(new Uint8Array(Buffer.from(box, "base64")), new Uint8Array(Buffer.from(JSON.stringify(v))))).toString("base64");

async function call(on: Instance, op: "browser_signins_get" | "browser_signins_put", who: LeadCaller, fields: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  try {
    // Through the lead calls' table, as a session's call comes.
    return await OPS[op]!(on.service, a, who, { op, ...fields });
  } catch (error) {
    if (error instanceof ToolError) return { refused: { code: error.code, message: error.message } };
    throw error;
  }
}
/** What the machine's node opens from a get: the set, or undefined when none was sent. */
function opened(got: Record<string, unknown>, secret: Uint8Array): SavedSignins | undefined {
  if (got.sealed === undefined) return undefined;
  const bytes = openSealed(secret, new Uint8Array(Buffer.from(String(got.sealed), "base64")));
  return bytes ? (JSON.parse(Buffer.from(bytes).toString("utf8")) as SavedSignins) : undefined;
}
const values = (s: SavedSignins | undefined) => (s?.cookies ?? []).map((c) => `${c.name}=${c.value}`).sort();

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  console.warn = (...args: unknown[]) => void said.push(args.join(" "));
  console.log = (...args: unknown[]) => void said.push(args.join(" "));
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p-owner', 'Ada', 'owner', 0)`;
  owner = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "owner", { role: "admin", human: true, person: "p-owner" }));
  await project(db, a, "m1", "p1", "App");
  await project(db, a, "m1", "p2", "Other");
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    for (const [m, secret] of [
      ["m1", own],
      ["runner", runner],
    ] as const) {
      await tx`insert into machines (machine_id, data) values (${m}, ${{ machineId: m, boxPubKey: Buffer.from(publicKeyOf(secret)).toString("base64") }}::jsonb)`;
    }
  });
  hubBox = (await owner.call<{ hubBoxKey: string }>("vault_status")).hubBoxKey;
});
afterAll(async () => {
  console.warn = log.warn;
  console.log = log.log;
  await stopCluster(db, one, two);
});

test("saves merge per cookie, newest wins, two at once on two instances both land; the next session gets them sealed to its own machine alone", async () => {
  // Two sessions of the bot end at once, on two instances: neither loses the other's sign-in.
  const [x, y] = await Promise.all([
    call(one, "browser_signins_put", caller(), { epoch: 0, sealed: sealedTo(hubBox, set([cookie("sid", SID, NOW - 2000)], [{ origin: "https://app.example", items: [["token", TOKEN]], at: NOW - 2000 }])) }),
    call(two, "browser_signins_put", caller(P1, "runner"), { epoch: 0, sealed: sealedTo(hubBox, set([cookie("pref", PREF, NOW - 1000)])) }),
  ]);
  expect([x, y]).toEqual([
    { saved: true, cookies: expect.any(Number) },
    { saved: true, cookies: expect.any(Number) },
  ]);
  // A later save of the same cookie wins; an older one doesn't.
  expect(await call(two, "browser_signins_put", caller(), { epoch: 0, sealed: sealedTo(hubBox, set([cookie("sid", SID_NEWER, NOW - 500)])) })).toEqual({ saved: true, cookies: 2 });
  expect(await call(one, "browser_signins_put", caller(), { epoch: 0, sealed: sealedTo(hubBox, set([cookie("sid", SID, NOW - 3000)])) })).toEqual({ saved: true, cookies: 2 });

  // fleetd's computers (another machine hosting the bot's session) get it sealed to their key, which the bot's own
  // machine's key doesn't open; and the other way round.
  const onRunner = await call(one, "browser_signins_get", caller(P1, "runner"));
  expect([onRunner.sealTo, onRunner.epoch]).toEqual([hubBox, 0]);
  expect(values(opened(onRunner, runner))).toEqual([`pref=${PREF}`, `sid=${SID_NEWER}`]);
  expect(opened(onRunner, runner)?.origins).toEqual([{ origin: "https://app.example", items: [["token", TOKEN]], at: NOW - 2000 }]);
  expect(opened(onRunner, own)).toBeUndefined();
  expect(values(opened(await call(two, "browser_signins_get", caller()), own))).toEqual([`pref=${PREF}`, `sid=${SID_NEWER}`]);

  // Another bot never sees them.
  expect(await call(one, "browser_signins_get", caller(P2))).toEqual({ sealTo: hubBox, epoch: 0 });
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    expect(await keptOf(tx as never, P1)).toEqual({ cookies: true, epoch: 0 });
    expect(await keptOf(tx as never, P2)).toEqual({ cookies: false, epoch: 0 });
  });
});

test("a save that isn't the workspace's box or a set is refused, and changes nothing", async () => {
  const other = Buffer.from(publicKeyOf(new Uint8Array(randomBytes(32)))).toString("base64");
  expect((await call(one, "browser_signins_put", caller(), { epoch: 0, sealed: sealedTo(other, set([cookie("sid", "x", NOW)])) })).refused).toMatchObject({ code: "invalid" });
  expect((await call(one, "browser_signins_put", caller(), { epoch: -1, sealed: sealedTo(hubBox, set([])) })).refused).toMatchObject({ code: "invalid" });
  expect((await call(one, "browser_signins_put", caller(), { epoch: 0, sealed: "" })).refused).toMatchObject({ code: "invalid" });
  expect(values(opened(await call(one, "browser_signins_get", caller()), own))).toEqual([`pref=${PREF}`, `sid=${SID_NEWER}`]);
});

test("Forget wipes the set in the workspace alone, run twice is the same, and a session that began before can't save it back", async () => {
  const forgot = { ok: true, next: "Its next browser session, on any computer, starts signed out of every site." };
  expect(await owner.call<Record<string, unknown>>("project_signins_forget", P1)).toEqual(forgot);
  const after = await call(one, "browser_signins_get", caller());
  expect(after).toEqual({ sealTo: hubBox, epoch: 1 });
  // A session that got epoch 0 before the Forget ends and saves: dropped.
  expect(await call(two, "browser_signins_put", caller(), { epoch: 0, sealed: sealedTo(hubBox, set([cookie("sid", SID, NOW)])) })).toEqual({ saved: false, cookies: 0, stale: true });
  expect(await call(one, "browser_signins_get", caller())).toEqual({ sealTo: hubBox, epoch: 1 });
  // Pressed again: still none, and every session before either press is still dropped.
  expect(await owner.call<Record<string, unknown>>("project_signins_forget", P1)).toEqual(forgot);
  expect(await call(one, "browser_signins_get", caller())).toEqual({ sealTo: hubBox, epoch: 2 });
  expect(await call(one, "browser_signins_put", caller(), { epoch: 1, sealed: sealedTo(hubBox, set([cookie("sid", SID, NOW)])) })).toEqual({ saved: false, cookies: 0, stale: true });
  // A session that began after it saves again.
  expect(await call(one, "browser_signins_put", caller(), { epoch: 2, sealed: sealedTo(hubBox, set([cookie("sid", SID_NEWER, NOW)])) })).toEqual({ saved: true, cookies: 1 });
  expect(values(opened(await call(one, "browser_signins_get", caller()), own))).toEqual([`sid=${SID_NEWER}`]);
  // The other bot's are untouched by this bot's Forget, and its own isn't made.
  expect(await db.admin`select project_id from browser_signins where team_id = ${a} order by project_id`).toEqual([{ project_id: "p1" }]);
});

test("no value is in a row in the clear, an event, an answer or a log line", async () => {
  const rows = JSON.stringify([
    (await db.admin<{ sealed: Uint8Array | null }[]>`select sealed from browser_signins where team_id = ${a}`).map((r) => (r.sealed ? Buffer.from(r.sealed).toString("latin1") : null)),
    await db.admin`select data from events where team_id = ${a}`,
    await db.admin`select data from jobs`,
  ]);
  for (const value of [SID, SID_NEWER, PREF, TOKEN]) {
    expect(rows.includes(value)).toBe(false);
    expect(said.join("\n").includes(value)).toBe(false);
  }
});
