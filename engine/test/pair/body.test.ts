// POST /pair and /pair/look read at most 4 KiB of a body, whether or not its length is told ahead.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { codeForPerson } from "../../src/pair/codes.ts";
import { pair, type PairContext, pairLook } from "../../src/pair/http.ts";
import { database, instance, stopCluster, team, type TestDb } from "../harness.ts";

const MAX = 4096;
const now = Date.UTC(2031, 2, 3, 10, 5);
let db: TestDb;
let one: Instance;
let at: PairContext;
const person = "p_ada";
const asTeam = <T>(work: (tx: Tx) => Promise<T>) => one.service.db.transaction(at.team, work);
const newCode = async () => (await asTeam((tx) => codeForPerson(tx, person, now))).code;

beforeAll(async () => {
  db = await database();
  at = { team: await team(db, "acme"), hubUrl: "https://acme.fleetd.test", hubName: "acme", address: "203.0.113.9", now };
  one = await instance(db, "one", { clock: { now: () => now } });
  await asTeam((tx) => tx`insert into people (person_id, name, role, created_ms) values (${person}, 'Ada', 'owner', ${now})`);
});
afterAll(() => stopCluster(db, one));

/** `text` sent in pieces of 1 KiB, with its length told ahead or not, and how much of it was read. */
function sending(text: string, told: boolean) {
  const bytes = new TextEncoder().encode(text);
  let read = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(to) {
      if (read >= bytes.byteLength) return to.close();
      const piece = bytes.slice(read, read + 1024);
      read += piece.byteLength;
      to.enqueue(piece);
    },
  }, { highWaterMark: 0 });
  const request = new Request("https://acme.fleetd.test/pair", { method: "POST", body, headers: told ? { "content-length": String(bytes.byteLength) } : {} });
  return { request, read: () => read };
}

/** A right code in a body of exactly `size` bytes. */
const padded = (code: string, size: number) => JSON.stringify({ code }).padEnd(size, " ");

for (const told of [true, false]) {
  test(`a body over 4 KiB is refused and not read to its end, its length ${told ? "told ahead" : "not told"}; one of 4 KiB is read`, async () => {
    for (const ask of [pair, pairLook]) {
      const code = await newCode();
      const big = sending(padded(code, MAX * 16), told);
      const refused = await ask(one.service.db, big.request, at);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ code: "invalid", message: expect.stringContaining("the body is over 4096 bytes") });
      expect(big.read()).toBeLessThanOrEqual(told ? 1024 : MAX + 2048);
      // One byte over is over; the code it held is still good.
      expect((await ask(one.service.db, sending(padded(code, MAX + 1), told).request, at)).status).toBe(400);
      expect((await ask(one.service.db, sending(padded(code, MAX), told).request, at)).status).toBe(200);
    }
  });
}
