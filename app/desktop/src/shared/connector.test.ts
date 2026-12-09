// The Agent connector's reading: a list never carries a key or a secret, even when the workspace sends one, so neither
// lands in a cache; a key and a secret come back only from the answer that made them.
import { describe, expect, it } from "vitest";
import { connectorCall, mayUntick, readConnectorAnswer, toggledBots } from "./connector";

const AT = "2026-10-19T10:00:00.000Z";
const conn = { id: "con_aaaaaaaa", name: "Hermes", via: "key", access: "send", bots: null, createdAt: AT, lastUsedAt: null, webhook: { url: "https://hooks.example.com/fleetd" } };

describe("readConnectorAnswer", () => {
  it("keeps no key or secret from a list", () => {
    const read = readConnectorAnswer({ op: "list" }, { address: "https://acme.fleetd.dev/mcp", canManage: true, connections: [{ ...conn, key: "fld_x", webhook: { url: conn.webhook.url, secret: "whsec_x" } }], key: "fld_y" });
    expect(JSON.stringify(read)).not.toMatch(/fld_|whsec_/u);
    expect(read).toEqual({ op: "list", list: { address: "https://acme.fleetd.dev/mcp", canManage: true, connections: [conn] } });
  });

  it("refuses a list whose address isn't https", () => {
    expect(readConnectorAnswer({ op: "list" }, { address: "http://acme.fleetd.dev/mcp", canManage: true, connections: [] })).toBeNull();
  });

  it("reads the key and the secret from the answers that made them", () => {
    expect(readConnectorAnswer({ op: "make", name: "Hermes", access: "send", bots: null }, { connection: conn, key: "fld_k", prompt: "p" })).toMatchObject({ key: "fld_k", prompt: "p" });
    expect(readConnectorAnswer({ op: "webhook", id: conn.id, url: conn.webhook.url }, { connection: conn, secret: "whsec_s" })).toMatchObject({ secret: "whsec_s" });
    expect(readConnectorAnswer({ op: "webhook", id: conn.id, url: conn.webhook.url }, { connection: conn })).toMatchObject({ secret: null });
  });
});

it("makes each call on the workspace's connections path, refusing an id that would leave it", () => {
  expect(connectorCall({ op: "disconnect", id: "con_a" })).toEqual({ method: "POST", path: "/accounts/v1/connections/con_a/disconnect", body: {} });
  expect(() => connectorCall({ op: "test", id: "../billing" })).toThrow();
});

it("comes back to every bot (new ones too) once each is ticked again", () => {
  const a = { machineId: "m", projectId: "a" };
  const b = { machineId: "m", projectId: "b" };
  expect(toggledBots({ bots: null }, a, [a, b])).toEqual([b]);
  expect(toggledBots({ bots: [b] }, a, [a, b])).toBeNull();
});

// The workspace refuses a connection with no bots: the last one ticked stays ticked.
it("never unticks the last bot a connection reaches", () => {
  const a = { machineId: "m", projectId: "a" };
  const b = { machineId: "m", projectId: "b" };
  expect(mayUntick({ bots: [a] }, a, [a, b])).toBe(false);
  expect(mayUntick({ bots: null }, a, [a])).toBe(false);
  expect(mayUntick({ bots: [a, b] }, a, [a, b])).toBe(true);
  expect(mayUntick({ bots: null }, a, [a, b])).toBe(true);
});
