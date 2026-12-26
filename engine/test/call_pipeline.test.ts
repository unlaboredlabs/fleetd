// Pipelined key verification in `callTool` (src/call.ts): mutating `scope: "read"` tools (like `pair_code_create` and
// `chat_pins_set`) never run speculatively ahead of `verify`, pipelined read-path tools run under a savepoint that
// rolls back before any re-run on permission change, and a handler that aborts the Postgres transaction surfaces its
// own error rather than verify's 25P02.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { ToolError } from "fleetd/shared/errors";
import type { Caller, Db, Service, Tx } from "../src/area.ts";
import { callTool } from "../src/call.ts";
import { connect } from "../src/db.ts";
import { database, type TestDb, team } from "./harness.ts";

let db: TestDb;
let serviceDb: Db;
let teamId: string;

const ADMIN: Caller = {
  keyId: "key_aaaaaaaa",
  name: "ada",
  kind: "human",
  prefix: "fld_aaaaaa",
  grants: [{ role: "admin", machines: "*" }],
  createdAt: new Date(0).toISOString(),
  person: { personId: "p_aaaaaaaa", name: "Ada" },
};
const READ_ONLY: Caller = {
  ...ADMIN,
  grants: [{ role: "read", machines: "*" }],
};
const ADMIN_NARROWED: Caller = {
  ...ADMIN,
  grants: [{ role: "admin", machines: ["m1"] }],
};

function makeService(tools: Record<string, (call: { tx: Tx; caller: Caller }, input: unknown) => Promise<unknown>>): Service {
  return {
    db: serviceDb,
    clock: { now: () => 1_000_000 },
    registry: { tools: new Map(Object.entries(tools)), guards: [], observers: new Map() },
  } as unknown as Service;
}

beforeAll(async () => {
  db = await database();
  serviceDb = connect(db.directUrl, { max: 4, prepare: true });
  teamId = await team(db, "pipeline");
});
afterAll(async () => {
  await serviceDb.close();
  await db.drop();
});

test("mutating scope:read tools (pair_code_create, chat_pins_set) never run speculatively before verify", async () => {
  const runs: { tool: string; role: string }[] = [];
  const service = makeService({
    pair_code_create: async ({ tx, caller }) => {
      const role = caller.grants[0]?.role ?? "none";
      runs.push({ tool: "pair_code_create", role });
      if (role !== "admin") throw new ToolError("forbidden", "Requires admin role.");
      const code = `code-${runs.length}-${role}`;
      await tx`insert into pair_codes (hash, name, expires_ms, role, created_ms, person_id) values (${code}, 'dev', 9999999, ${role}, 1000000, 'p_aaaaaaaa')`;
      return { code, expiresAt: new Date(9999999).toISOString() };
    },
    chat_pins_set: async ({ tx, caller }) => {
      const role = caller.grants[0]?.role ?? "none";
      runs.push({ tool: "chat_pins_set", role });
      await tx`insert into chat_pins (person_id, refs) values ('p_aaaaaaaa', ${JSON.stringify([{ machineId: "m1", projectId: "p1" }])})
        on conflict (team_id, person_id) do update set refs = excluded.refs`;
      return { pins: [] };
    },
  });

  // 1. Stale admin caller demoted to read-only: pair_code_create must NOT run with stale admin or insert a row.
  const denied = await callTool(service, teamId, ADMIN, "pair_code_create", { name: "dev" }, {
    verify: async () => READ_ONLY,
  });
  expect(denied?.isError).toBe(true);
  expect(denied?.value).toMatchObject({ code: "forbidden" });
  expect(runs).toEqual([{ tool: "pair_code_create", role: "read" }]);
  expect(await db.admin`select hash from pair_codes where team_id = ${teamId}::uuid`).toEqual([]);

  // 2. Permission change between two allowed roles: pair_code_create runs ONCE (no duplicate row).
  runs.length = 0;
  const ok = await callTool(service, teamId, ADMIN, "pair_code_create", { name: "dev" }, {
    verify: async () => ADMIN_NARROWED,
  });
  expect(ok?.isError).toBe(false);
  expect(runs).toEqual([{ tool: "pair_code_create", role: "admin" }]);
  expect(await db.admin`select hash from pair_codes where team_id = ${teamId}::uuid`).toHaveLength(1);

  // 3. chat_pins_set runs once after verify even when permissions changed.
  runs.length = 0;
  const pinned = await callTool(service, teamId, ADMIN, "chat_pins_set", { pins: [] }, {
    verify: async () => READ_ONLY,
  });
  expect(pinned?.isError).toBe(false);
  expect(runs).toEqual([{ tool: "chat_pins_set", role: "read" }]);
});

test("pipelined read tool rolls back to its savepoint before re-running on permission change (including writes and SQL aborts)", async () => {
  let calls = 0;
  const service = makeService({
    hub_info: async ({ tx, caller }) => {
      calls++;
      const role = caller.grants[0]?.role ?? "none";
      if (calls === 1) {
        // Speculative first run writes a row and then aborts a statement: rolling back to savepoint must undo both.
        await tx`insert into pair_codes (hash, name, expires_ms, role, created_ms) values ('speculative-row', 'stale', 9999999, 'admin', 1000000)`;
        await tx`select 1 / 0`;
      }
      await tx`insert into pair_codes (hash, name, expires_ms, role, created_ms) values (${`rerun-${role}`}, 'fresh', 9999999, ${role}, 1000000)`;
      return { protocol: 1, version: "test", admin: role === "admin", people: 1, busy: [], leftOut: [], next: "" };
    },
  });

  const res = await callTool(service, teamId, ADMIN, "hub_info", {}, {
    verify: async (tx) => {
      await tx`select 1`;
      return READ_ONLY;
    },
  });
  expect(res?.isError).toBe(false);
  expect(res?.value).toMatchObject({ admin: false });
  expect(calls).toBe(2);
  const rows = await db.admin<{ hash: string }[]>`select hash from pair_codes where team_id = ${teamId}::uuid and hash in ('speculative-row', 'rerun-read')`;
  expect(rows.map((r) => r.hash)).toEqual(["rerun-read"]);
});

test("revoked key on a pipelined read tool returns unauthorized and rolls back any speculative writes", async () => {
  const service = makeService({
    hub_info: async ({ tx }) => {
      await tx`insert into pair_codes (hash, name, expires_ms, role, created_ms) values ('revoked-speculative', 'stale', 9999999, 'admin', 1000000)`;
      return { protocol: 1, version: "test", admin: true, people: 1, busy: [], leftOut: [], next: "" };
    },
  });
  const res = await callTool(service, teamId, ADMIN, "hub_info", {}, {
    verify: async () => {
      throw new ToolError("forbidden", "This key was revoked.");
    },
  });
  expect(res?.isError).toBe(true);
  expect(res?.unauthorized).toBe(true);
  const rows = await db.admin`select hash from pair_codes where team_id = ${teamId}::uuid and hash = 'revoked-speculative'`;
  expect(rows).toEqual([]);
});
