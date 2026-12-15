// `fleetd init`'s own Claude step against a stand-in hub client: the hub's API key is sealed here to each machine (never
// the agents' Mac), with Anthropic's own endpoint kept as none.
import { expect, test } from "bun:test";
import { boxesOf, endpointProblem, keyOf, sealTo } from "../../src/cli/setup/connect_steps.ts";
import type { McpClient } from "../../src/cli/mcp_client.ts";
import { openSealed, publicKeyOf } from "../../src/shared/sealed_box.ts";
import { Fleet } from "./fleet.ts";

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const secretA = new Uint8Array(32).fill(7);
const secretB = new Uint8Array(32).fill(9);
const machines = [
  { machineId: "devbox", boxPubKey: b64(publicKeyOf(secretA)) },
  { machineId: "hosted", boxPubKey: b64(publicKeyOf(secretB)), runner: true },
  { machineId: "mac", boxPubKey: b64(publicKeyOf(secretB)), agentsMac: true },
  { machineId: "old" },
];

test("the key is sealed to each machine's box key, the agents' Mac never; a pasted line is trimmed", () => {
  const boxes = boxesOf(machines);
  expect(boxes.map((b) => b.machineId)).toEqual(["devbox", "hosted"]);
  const sealed = sealTo(boxes, "sk-ant-api03-standin");
  expect(new TextDecoder().decode(openSealed(secretA, Buffer.from(sealed[0]!.sealed, "base64"))!)).toBe("sk-ant-api03-standin");
  expect(new TextDecoder().decode(openSealed(secretB, Buffer.from(sealed[1]!.sealed, "base64"))!)).toBe("sk-ant-api03-standin");
  expect(keyOf(' "sk-ant-api03-x"\n')).toBe("sk-ant-api03-x");
  expect(keyOf("two words")).toBeUndefined();
  expect(keyOf("")).toBeUndefined();
  expect(endpointProblem("http://100.101.102.103:8317")).toBeUndefined();
  expect(endpointProblem("http://devbox.tail1234.ts.net:8317/v1")).toBeUndefined();
  expect(endpointProblem("100.101.102.103:8317")).toBe("the endpoint must start with https:// or http://");
  expect(endpointProblem("http://example.com")).toMatch(/^the endpoint must start with https:\/\//u);
});

test("the save speaks for the workspace's owner, as only a person who administers it may, through a key revoked after", async () => {
  const { connect } = await import("../../src/cli/setup/doctor.ts");
  const { asOwner } = await import("../../src/cli/setup/connect_steps.ts");
  const { callFor } = await import("../../src/cli/setup/steps.ts");
  const { listKeys, openHub } = await import("../../src/cli/store.ts");
  const fleet = new Fleet("connect-steps");
  try {
    await fleet.startHub();
    const set = (c: McpClient) => callFor(c, "claude_hub_api_set", { sealed: [], endpoint: "http://100.101.102.103:8317" }, 30_000);
    // The CLI's own key is an agent's: the hub refuses it this.
    await expect(set(await connect(fleet.hubHome))).rejects.toMatchObject({ message: expect.stringContaining("owners and admins") });
    // As the owner, the hub takes the call: it has no key yet to keep under a new endpoint, so it says that instead.
    await expect(asOwner(fleet.hubHome, set)).rejects.toMatchObject({ message: "The workspace has no API key to keep." });
    const db = openHub(fleet.hubHome);
    try {
      const made = listKeys(db).filter((k) => k.name === "fleetd init");
      expect(made).toHaveLength(1);
      expect([made[0]!.kind, made[0]!.revokedAt === undefined]).toEqual(["human", false]);
    } finally {
      db.conn.close();
    }
  } finally {
    await fleet.stop();
  }
}, 60_000);
