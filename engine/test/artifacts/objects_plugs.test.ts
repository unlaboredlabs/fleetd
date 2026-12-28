// What a self-hosted team's storage counts and sweeps (src/plugs/objects.ts): no folder there is the service's own.
// An unfilled copy of the file, as the cloud's areas fill the one every test shares.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Tx } from "../../src/area.ts";
import { storedBytes, takeCopies, WRITE_STALE_MS } from "../../src/artifacts/objects.ts";
import type * as Plugs from "../../src/plugs/objects.ts";
import * as shared from "../../src/plugs/objects.ts";
import { asTeam, database, team, type TestDb } from "../harness.ts";

const file = "../../src/plugs/objects.ts?unfilled";
const plugs = (await import(file)) as typeof Plugs;
const filled = { copies: shared.copyFolders(), uncounted: shared.uncountedFolders() };
const answer = (of: typeof filled) => {
  shared.copyFolders.fill(() => of.copies);
  shared.uncountedFolders.fill(() => of.uncounted);
};

let db: TestDb;
beforeAll(async () => void (db = await database()));
afterAll(async () => {
  answer(filled);
  await db.drop();
});

test("by itself every folder is the team's own but uploads and previews, and no write is a copy's", async () => {
  const a = await team(db, "a");
  await asTeam(db, a, async (tx) => {
    await tx`insert into stored_objects (path, bytes, at_ms) values ('attachments/a', 1, 0), ('kept/x/p', 10, 0), ('transfer/u/0', 100, 0), ('previews/p', 1000, 0)`;
    await tx`insert into object_moves (kind, path, at_ms) values ('write', 'kept/x/w/1', 0), ('write', 'attachments/b', 0)`;
  });
  const seen = () => asTeam(db, a, async (tx: Tx) => ({ stored: await storedBytes(tx), copies: await takeCopies(tx, WRITE_STALE_MS + 1) }));
  answer({ copies: plugs.copyFolders(), uncounted: plugs.uncountedFolders() });
  expect(await seen()).toEqual({ stored: 11, copies: [] });
  // The same rows, once a service says which folders are its own.
  answer({ copies: "^kept/[^/]+/w/[^/]+$", uncounted: ["kept/"] });
  expect(await seen()).toEqual({ stored: 1, copies: ["kept/x/w/1"] });
});
