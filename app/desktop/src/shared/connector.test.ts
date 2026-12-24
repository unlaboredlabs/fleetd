// The Agent connector's reading: a list never carries a key or a secret, even when the workspace sends one, so neither
// lands in a cache; a key and a secret come back only from the answer that made them.
import { describe, expect, it } from "vitest";
import { connectorCall, readConnectorAnswer, webhookTrouble, type Connection } from "./connector";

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
});

it("makes each call on the workspace's connections path, refusing an id that would leave it", () => {
  expect(connectorCall({ op: "disconnect", id: "con_a" })).toEqual({ method: "POST", path: "/accounts/v1/connections/con_a/disconnect", body: {} });
  expect(() => connectorCall({ op: "test", id: "../billing" })).toThrow();
});

describe("webhookTrouble", () => {
  const at = (over: Partial<Pick<Connection, "webhook" | "lastUsedAt" | "access">> = {}) =>
    webhookTrouble({ access: "send", lastUsedAt: AT, webhook: { url: conn.webhook.url }, ...over });

  it("says nothing when there is no webhook or it is healthy", () => {
    expect(at({ webhook: null })).toBeNull();
    expect(at()).toBeNull();
  });

  it("describes a failing webhook calmly, staying true to access and whether the app has been used", () => {
    const failing = { url: conn.webhook.url, lastError: "Your receiver answered 401" };
    expect(at({ webhook: failing })).toEqual({
      text: "It can message your bots, but isn't told when they answer.",
      detail: "Your receiver answered 401. Ask the app to set its webhook again.",
      stopped: false,
      tone: "warning",
    });
    expect(at({ access: "read", webhook: failing })).toEqual({
      text: "It can check on your bots, but isn't told when they answer.",
      detail: "Your receiver answered 401. Ask the app to set its webhook again.",
      stopped: false,
      tone: "warning",
    });
    expect(at({ lastUsedAt: null, webhook: failing })).toEqual({
      text: "Not used yet, and isn't told when your bots answer.",
      detail: "Your receiver answered 401. Ask the app to set its webhook again.",
      stopped: false,
      tone: "warning",
    });
  });

  it("describes a stopped webhook calmly and prefers stopped over lastError", () => {
    const stopped = {
      url: conn.webhook.url,
      stopped: "Your receiver answered 410 Gone, so fleetd stopped sending events. Set the address again to start.",
      lastError: "Your receiver answered 410.",
    };
    expect(at({ webhook: stopped })).toEqual({
      text: "It can message your bots, but its webhook was stopped.",
      detail: "Your receiver answered 410 Gone, so fleetd stopped sending events. Ask the app to set its webhook again, or start it again here.",
      stopped: true,
      tone: "warning",
    });
    expect(at({ access: "read", webhook: stopped })).toEqual({
      text: "It can check on your bots, but its webhook was stopped.",
      detail: "Your receiver answered 410 Gone, so fleetd stopped sending events. Ask the app to set its webhook again, or start it again here.",
      stopped: true,
      tone: "warning",
    });
    expect(at({ lastUsedAt: null, webhook: stopped })).toEqual({
      text: "Not used yet, and its webhook was stopped.",
      detail: "Your receiver answered 410 Gone, so fleetd stopped sending events. Ask the app to set its webhook again, or start it again here.",
      stopped: true,
      tone: "warning",
    });
  });
});
