// Which addresses a computer of the team's is told it may call for a model endpoint someone added, at each launch on it.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { type EndpointReach, endpointReach } from "../../src/plugs.ts";
import { tailnetSeen } from "../../src/plugs/frame.ts";
import { connectionRefusal, launchConnection } from "../../src/projects/connections.ts";
import type { TailnetSeen } from "../../src/tailnet/destination.ts";
import { stopCluster, startTeamPair, type TestDb } from "../harness.ts";

const AT = "2031-05-06T07:08:09.000Z";
const MODEL = "@k3f9x2ab/qwen3";
const NAMED = "https://gpu.acme-net.ts.net/v1";
const TAILNET = "http://100.64.0.2:8000/v1";
/** This computer, its networks, a cloud's metadata, and one that is public. */
const OTHERS = ["http://127.0.0.1:11434/v1", "http://[::1]:11434/v1", "http://localhost:11434/v1", "http://192.168.1.20:8000/v1", "http://10.0.0.5/v1", "http://169.254.169.254/v1", "http://[fe80::1]/v1", "https://ai.acme.example/v1"];
const UNKNOWN = "Local is on a tailnet, and fleetd doesn't know which one is this workspace's.";

let db: TestDb;
let a: string;
let one: Instance;
let two: Instance;

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock: { now: () => Date.parse(AT) } }));
  await db.admin`insert into ai_connections (team_id, id, name, address, kinds, key_header, has_key, tested_at, created_at, updated_at, updated_by)
    values (${a}, 'k3f9x2ab', 'Local', 'https://ai.acme.example/v1', '["chat"]', 'bearer', 0, ${AT}, ${AT}, ${AT}, '{}')`;
  await db.admin`insert into ai_connection_models (team_id, connection_id, id, facts, enabled, updated_at) values (${a}, 'k3f9x2ab', 'qwen3', '{"kind":"chat"}', 1, ${AT})`;
});
afterAll(() => stopCluster(db, one, two));

const answers = (given: () => unknown) => endpointReach.fill(given as () => EndpointReach);
const tailnet = (seen: TailnetSeen) => tailnetSeen.fill(async () => seen);
const off = () => tailnet({ state: { status: "off" }, suffix: undefined });
afterEach(() => {
  answers(() => "public");
  off();
});

const inTeam = <T>(work: (tx: Tx) => Promise<T>) => one.service.db.transaction(a, work);
/** What a launch at `address` is told of where it may go, or why it is refused, which each check before a launch says too. */
async function told(address: string): Promise<unknown> {
  await db.admin`update ai_connections set address = ${address} where team_id = ${a}`;
  const launch = await inTeam((tx) => launchConnection(tx, MODEL, "m1"));
  const refused = await inTeam((tx) => connectionRefusal(tx, MODEL, "m1"));
  if (launch === undefined) throw new Error("no launch");
  if ("message" in launch) {
    expect(refused).toEqual(launch);
    return launch.message;
  }
  expect(refused).toBeUndefined();
  expect(launch.address).toBe(address);
  return launch.reach ?? "as added";
}

async function onlyPublic(): Promise<void> {
  for (const address of [...OTHERS, NAMED]) expect([address, await told(address)]).toEqual([address, "public"]);
  expect(await told(TAILNET)).toBe(UNKNOWN);
}

test("nobody answered: only public addresses, and the team's own tailnet once it is known", async () => {
  expect((await import("../../src/plugs.ts?unfilled-endpoints" as string) as { endpointReach: typeof endpointReach }).endpointReach()).toBe("public");
  await onlyPublic();
  tailnet({ state: { status: "connected" } as TailnetSeen["state"], suffix: "acme-net.ts.net" });
  for (const address of [TAILNET, NAMED]) expect(await told(address)).toEqual({ tailnet: "acme-net.ts.net" });
  for (const address of OTHERS) expect([address, await told(address)]).toEqual([address, "public"]);
});

test.each([
  ["none", () => undefined],
  ["null", () => null],
  ["yes", () => true],
  ["another word", () => "all"],
  ["a list", () => ["as_added"]],
  ["one that is still to come", async () => "as_added"],
  ["an error", () => {
    throw new Error("no answer");
  }],
] as [string, () => unknown][])("an answer that is no answer allows only public addresses: %s", async (_, given) => {
  answers(given);
  await onlyPublic();
});

test("a service on the team's own network lets its computers call an endpoint where it was added, on a tailnet it doesn't know too", async () => {
  answers(() => "as_added");
  for (const address of [...OTHERS, NAMED, TAILNET]) expect([address, await told(address)]).toEqual([address, "as added"]);
  // One that was removed is still refused.
  expect(await inTeam((tx) => connectionRefusal(tx, "@k3f9x2ab/gone", "m1"))).toHaveProperty("message");
});
