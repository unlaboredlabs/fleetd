import { expect, it } from "vitest";
import type { McpServer } from "../../../shared/contracts";
import type { Connection } from "../../../shared/connector";
import { appStand, standOf, tailscaleStand } from "./stand";

const AT = "2026-12-20T10:00:00.000Z";
const server = (more: Partial<McpServer> = {}): McpServer => ({
  scope: { kind: "global" },
  name: "docs",
  enabled: true,
  roles: { lead: true, writers: true, reviewers: true },
  transport: { type: "http", url: "https://docs.example.com/mcp" },
  updatedAt: AT,
  ...more,
});
const google = (oauth: Partial<NonNullable<McpServer["oauth"]>>) =>
  server({ name: "google", provider: "composio", oauth: { status: "connected", issuer: "https://accounts.google.com", signedInAt: AT, account: "sam@example.com", ...oauth } });
const around = { bots: [], tested: undefined, problem: null, machine: () => "devbox", tailnet: undefined, admin: true };

it("says nothing of one that works", () => {
  for (const s of [server(), google({})]) expect(standOf(s, around)).toEqual({ word: null, trouble: null, fix: null, on: true });
  expect(appStand({ webhook: null } as Connection)).toEqual({ trouble: null, fix: null });
  expect(tailscaleStand({ status: "connected", tailnet: "acme.com" }, true, null)).toEqual({ word: null, trouble: null });
});

it("gives everything that is wrong its words and its fix", () => {
  const stands = {
    ended: standOf(google({ status: "signed_out", problem: "Google ended this sign-in." }), around),
    partly: standOf(google({ missing: ["Calendar", "Drive"] }), around),
    unsigned: standOf(server({ oauth: { status: "signed_out", issuer: "https://docs.example.com" } }), around),
    tailnet: standOf(server({ transport: { type: "http", url: "http://devbox.tail1234.ts.net:8318/mcp" } }), { ...around, tailnet: { status: "off" } }),
  };
  expect(Object.fromEntries(Object.entries(stands).map(([k, s]) => [k, [s.trouble?.text, s.fix?.label]]))).toEqual({
    ended: ["Sign in needed. Google ended this sign-in.", "Reconnect"],
    partly: ["Calendar and Drive not allowed.", "Sign in again"],
    unsigned: ["Not signed in yet.", "Sign in"],
    tailnet: ["It needs Tailscale, which isn't connected.", "Connect Tailscale"],
  });
  const failing = { access: "send", lastUsedAt: AT, webhook: { url: "https://bots.example.com/fleetd", lastError: "Your receiver answered 401" } } as Connection;
  expect(appStand(failing)).toEqual({ trouble: { text: "It can message your bots, but isn't told when they answer.", tone: "warning" }, fix: { kind: "webhook", label: "Details" } });
  const stopped = { access: "send", lastUsedAt: AT, webhook: { url: "https://bots.example.com/fleetd", stopped: "Your receiver answered 410 Gone, so fleetd stopped sending events. Set the address again to start." } } as Connection;
  expect(appStand(stopped)).toEqual({ trouble: { text: "It can message your bots, but its webhook was stopped.", tone: "warning" }, fix: { kind: "webhook", label: "Details" } });
  const unused = { access: "send", lastUsedAt: null, webhook: { url: "https://bots.example.com/fleetd", lastError: "Your receiver answered 401." } } as Connection;
  expect(appStand(unused)).toEqual({ trouble: { text: "Not used yet, and isn't told when your bots answer.", tone: "warning" }, fix: { kind: "webhook", label: "Details" } });
});

it("says why a Test got no answer in plain words, and keeps the server's own", () => {
  const why = (error: string) => {
    const kept = standOf(server({ testFailed: { at: AT, machineId: "devbox", error } }), around);
    const now = standOf(server(), { ...around, tested: { machineId: "devbox", result: { error } } });
    expect([kept.fix?.label, now.fix?.label]).toEqual(["Test again", "Test again"]);
    expect(kept.trouble?.text).toBe(`Last Test f${now.trouble?.text.slice(1) ?? ""}`);
    return now.trouble?.text;
  };
  expect(why("getaddrinfo ENOTFOUND mcp.example.com")).toBe("Failed on devbox: mcp.example.com can't be found.");
  expect(why("connect ECONNREFUSED 127.0.0.1:8318")).toBe("Failed on devbox: nothing is running at 127.0.0.1:8318.");
  expect(why("connect ETIMEDOUT")).toBe("Failed on devbox: its address can't be reached.");
  expect(why("read ECONNRESET")).toBe("Failed on devbox: the server cut the connection.");
  expect(why("The server answered 502")).toBe("Failed on devbox: The server answered 502.");
});

it("tells a member who fixes Tailscale, with no button that wouldn't work", () => {
  const s = standOf(server({ transport: { type: "http", url: "http://devbox.tail1234.ts.net/mcp" } }), { ...around, admin: false, tailnet: { status: "off" } });
  expect([s.trouble?.text, s.fix]).toEqual(["It needs Tailscale. An admin connects it.", null]);
});

it("says a switch or a choice of bots that didn't save over anything else", () => {
  expect(standOf(server(), { ...around, problem: "The change wasn't saved." }).trouble?.text).toBe("The change wasn't saved.");
});
