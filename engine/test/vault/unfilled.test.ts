// What the vault, Google and MCP servers go by where nothing private is there (src/plugs/sign_in.ts, a copy nobody filled):
// no computers of fleetd's, no limit set by private code, nothing kept elsewhere. The pieces of SQL run in the statements' shapes.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Service, Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import type * as Plugs from "../../src/plugs/sign_in.ts";
import { database, instance, stopCluster, team, type TestDb } from "../harness.ts";

const file = "../../src/plugs/sign_in.ts?unfilled";
const plugs = (await import(file)) as typeof Plugs;

let db: TestDb;
let one: Instance;
let acme: string;
beforeAll(async () => {
  db = await database();
  acme = await team(db, "acme");
  one = await instance(db, "one");
});
afterAll(() => stopCluster(db, one));

const inTeam = <T>(work: (tx: Tx) => Promise<T>) => one.service.db.transaction(acme, work) as Promise<T>;

test("with no computers of fleetd's, no session holds a sign-in's renewal, and a machine's or the service's claim still does", async () => {
  const held = await inTeam((tx) => tx<{ renewing: string | null; held: boolean | null }[]>`
    select renewing, (renewing like 'node:%' or renewing like 'service:%' or ${plugs.computerUp(tx, tx`renewing`)}) as held
    from (values (1, 'a-session'), (2, 'node:mac'), (3, 'service:pass')) v (n, renewing) order by n`);
  expect(held.map((x) => x.held)).toEqual([false, true, true]);
});

test("with none, no prompt waits there and there is no key to seal to", async () => {
  const [row] = await inTeam((tx) => tx<{ prompts: string[] }[]>`select array(select 'a/b' union ${plugs.promptsOnComputers(tx, "mcp__google__")}) as prompts`);
  expect(row?.prompts).toEqual(["a/b"]);
  expect(await inTeam((tx) => plugs.computersKey(tx))).toBeUndefined();
});

test("no limit set by private code, no Google account known elsewhere, and nothing more to wake or wrap again", async () => {
  const service = {} as Service;
  await inTeam((tx) => plugs.countRoom(tx, "mcp_servers"));
  await inTeam((tx) => plugs.googleChosen(tx, "an account", "a Google id"));
  expect(await inTeam((tx) => plugs.googleAlreadyAt(tx, "an account"))).toBeUndefined();
  plugs.wakeErasures(service);
  await plugs.rewrapOthers(service);
});
