// A machine's proof in its upgrade (src/link/proof.ts): an enrolled machine with a proof that holds skips the
// instance's waiting places, so a full waiting pool doesn't keep it out; any proof that doesn't hold, or one past
// its caps, just waits like a socket with no proof, and is never refused for it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { PROTOCOL_VERSION } from "fleetd/contracts";
import { FakeNode, nodeKey } from "fleetd/fakes/node";
import { makeUpgradeProof } from "fleetd/shared/upgrade_proof";
import type { Instance } from "../../src/instance.ts";
import { createEnrollToken } from "../../src/link/area.ts";
import { PROOF_SKEW_MS } from "../../src/link/proof.ts";
import { BASE_DOMAIN, CALLER_HEADER, database, instance, type TestDb, team } from "../harness.ts";
import { type RawSocket, rawSocket } from "../raw_socket.ts";
import { clock, NOW } from "./fixtures.ts";
import { front } from "./front.ts";

let db: TestDb;
/** Its waiting places hold one socket; a test fills it. */
let full: Instance;
/** The default places. */
let roomy: Instance;
let alpha: string;
const key = nodeKey();
const other = nodeKey();

beforeAll(async () => {
  // The clock test/link/fixtures.ts shares: where the file before this one left it is not this file's.
  clock.at = NOW;
  db = await database();
  alpha = await team(db, "alpha");
  await team(db, "beta");
  full = await instance(db, "full", { clock, waiting: { perAddress: 1, perPrefix: 1, total: 1 } });
  roomy = await instance(db, "roomy", { clock });
  // Machine m1 joins alpha with its code, through roomy: from here on it has an enrolled key.
  const address = front("alpha", [roomy.httpPort]);
  const code = await roomy.service.db.transaction(alpha, (tx) => createEnrollToken(tx, clock, "m1"));
  const node = new FakeNode(address.link, { machineId: "m1", key, enrollToken: code.token });
  await node.tag("welcome");
  node.close();
  await node.closed;
  await address.stop();
});
afterAll(async () => {
  await Promise.all([full.stop(), roomy.stop()]);
  await db.drop();
});

/** m1's proof for `teamName`'s address, made at `now` with `sign`. */
const proof = (teamName = "alpha", now = clock.now(), sign = key.sign, machineId = "m1") =>
  makeUpgradeProof({ url: `wss://${teamName}.${BASE_DOMAIN}/node/link`, machineId, pubKey: key.pubKey, now, sign });

/** An upgrade to `/node/link` of `teamName` on `port` from `from` with `headers`: its status, and the socket when 101. */
const upgrade = (port: number, teamName: string, from: string, headers: Record<string, string> = {}): Promise<RawSocket> =>
  rawSocket(port, "/node/link", teamName, { [CALLER_HEADER]: from, ...headers });

/** A link that sends its hello on the challenge: whether it was welcomed, else its close. */
async function link(port: number, teamName: string, from: string, headers: Record<string, string>): Promise<{ welcomed: boolean; ws: WebSocket }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/node/link`, { headers: { Host: `${teamName}.${BASE_DOMAIN}`, [CALLER_HEADER]: from, ...headers } } as never);
  const welcomed = await new Promise<boolean>((resolve) => {
    ws.addEventListener("message", (e) => {
      const frame = JSON.parse(e.data as string) as { t: string; nonce?: string };
      if (frame.t === "challenge") {
        ws.send(JSON.stringify({ t: "hello", machineId: "m1", name: "m1", tags: [], nodeVersion: "0.0.0-test", protocol: PROTOCOL_VERSION, pubKey: key.pubKey, sig: key.sign(frame.nonce as string), boxPubKey: "Ym94", capabilities: [] }));
      }
      if (frame.t === "welcome") resolve(true);
    });
    ws.addEventListener("close", () => resolve(false));
  });
  return { welcomed, ws };
}

async function closeAll(sockets: RawSocket[]): Promise<void> {
  for (const s of sockets) s.end();
  await Promise.all(sockets.map((s) => s.closed));
}

test("a stale, future, forged or misdirected proof, or a removed machine's, is no proof: it waits, and is never refused for it", async () => {
  const filler = await upgrade(full.httpPort, "beta", "198.51.100.3");
  const none = [
    proof("alpha", clock.now() - PROOF_SKEW_MS - 1_000),
    proof("alpha", clock.now() + PROOF_SKEW_MS + 1_000),
    proof("alpha", clock.now(), other.sign),
    // Made for beta's address, sent to alpha's; and alpha's sent to beta, which has no m1.
    proof("beta"),
  ];
  for (const [i, headers] of none.entries()) expect((await upgrade(full.httpPort, "alpha", `203.0.113.${30 + i}`, headers)).status).toBe(429);
  expect((await upgrade(full.httpPort, "beta", "203.0.113.40", proof())).status).toBe(429);
  await closeAll([filler]);

  // Where there is room, the same stale proof waits like any socket, and the hello links it.
  const stale = await link(roomy.httpPort, "alpha", "203.0.113.41", proof("alpha", clock.now() - 10 * PROOF_SKEW_MS));
  expect(stale.welcomed).toBe(true);
  stale.ws.close();

  // A removed machine's key is gone: its proof is no proof.
  await db.admin`delete from node_keys where team_id = ${alpha} and machine_id = 'm1'`;
  const filler2 = await upgrade(full.httpPort, "beta", "198.51.100.4");
  expect((await upgrade(full.httpPort, "alpha", "203.0.113.42", proof())).status).toBe(429);
  await closeAll([filler2]);
  await db.admin`insert into node_keys (team_id, machine_id, pub_key) values (${alpha}, 'm1', ${key.pubKey})`;
});
