import { describe, expect, it } from "vitest";
import type { McpServer } from "../../../shared/contracts";
import { NAMED, turnOnInput } from "./namedServers";

const scope = { kind: "project" as const, machineId: "devbox", projectId: "ada" };
const PAPER = NAMED.find((n) => n.id === "paper");
if (PAPER === undefined) throw new Error("no Paper");

const server = (name: string, url: string, more: Partial<McpServer> = {}): McpServer => ({
  scope,
  name,
  enabled: true,
  roles: { lead: true, writers: true, reviewers: true },
  transport: { type: "http", url },
  headers: [],
  updatedAt: "2026-10-27T10:00:00.000Z",
  ...more,
});

describe("named MCP servers", () => {
  it("imports no package, so the phone reads it as it is", async () => {
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(new URL("./namedServers.ts", import.meta.url), "utf8");
    expect([...text.matchAll(/from "([^"]+)"/gu)].map((m) => m[1])).toEqual(["../../../shared/contracts"]);
  });

  it("turns one back on as it was, its key kept", () => {
    const off = server("paper", PAPER.url, { enabled: false, roles: { lead: true, writers: false, reviewers: false }, headers: [{ name: "Authorization", kind: "secret", sealedOn: [] }] });
    expect(turnOnInput(off)).toMatchObject({ name: "paper", enabled: true, roles: { lead: true, writers: false, reviewers: false }, headers: [{ kind: "keep", name: "Authorization" }] });
  });
});
