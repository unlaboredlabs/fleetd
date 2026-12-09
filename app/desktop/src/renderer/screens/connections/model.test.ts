import { describe, expect, it } from "vitest";
import type { McpServer } from "../../../shared/contracts";
import {
  draftOf,
  emptyDraft,
  initialOf,
  onForBots,
  pasteValue,
  splitCommand,
  suggestedName,
  toInput,
  valueMode,
  withBots,
  withEnabled,
} from "./model";
import { requestOf } from "./signInModel";

const TEAM = { kind: "global" as const };
const server = (name: string, url: string, more: Partial<McpServer> = {}): McpServer => ({
  scope: TEAM,
  name,
  enabled: true,
  roles: { lead: true, writers: true, reviewers: true },
  transport: { type: "http", url },
  headers: [],
  updatedAt: "2026-11-22T10:00:00.000Z",
  ...more,
});
const signedIn = { status: "connected", issuer: "https://auth.example" } as const;
const ada = { machineId: "devbox", projectId: "ada", title: "ada" };

describe("Connections", () => {
  it("imports no package, so the phone reads it as it is", async () => {
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(new URL("./model.ts", import.meta.url), "utf8");
    expect([...text.matchAll(/from "([^"]+)"/gu)].map((m) => m[1])).toEqual(["../../../shared/contracts", "../../../shared/claudeEndpoint", "../settings/namedServers"]);
  });

  it("shows a custom MCP's switch off for bots while it waits on a sign-in (F1868)", () => {
    const linear = server("linear", "https://mcp.linear.app/sse", { oauth: { status: "signed_out", issuer: "https://linear.app" } });
    expect(onForBots(linear)).toBe(false);
    expect(onForBots({ ...linear, oauth: signedIn })).toBe(true);
    // A Test that found a sign-in counts too, and a switch turned off stays off once signed in.
    expect(onForBots(server("a", "https://a.example"), { machineId: "devbox", result: { signIn: true } })).toBe(false);
    expect(onForBots({ ...linear, enabled: false, oauth: signedIn })).toBe(false);
  });

  it("splits a command as a shell does and names it after what it runs", () => {
    expect(splitCommand(`npx -y @acme/mcp-server --root "/srv/my docs" 'a b'`)).toEqual(["npx", "-y", "@acme/mcp-server", "--root", "/srv/my docs", "a b"]);
    expect(splitCommand(`run ""`)).toEqual(["run", ""]);
    expect(suggestedName({ kind: "command", url: "", command: "npx -y @modelcontextprotocol/server-github" })).toBe("github");
    expect(suggestedName({ kind: "command", url: "", command: "uvx mcp-server-fetch@1.2" })).toBe("fetch");
    expect(suggestedName({ kind: "url", url: "https://mcp.linear.app/sse", command: "" })).toBe("linear");
    expect(suggestedName({ kind: "url", url: "http://devbox.tail1234.ts.net:8080/mcp", command: "" })).toBe("devbox");
    // An address is named whole, not by its first number.
    expect(suggestedName({ kind: "url", url: "http://100.101.102.103:8765/mcp", command: "" })).toBe("100-101-102-103");
    expect(suggestedName({ kind: "url", url: "http://[fd7a:115c:a1e0::1]:8765/mcp", command: "" })).toBe("fd7a-115c-a1e0-1");
    expect(initialOf("linear")).toBe("L");
    expect(initialOf("_x")).toBe("X");
  });

  it("edits a saved server as it is: its scope, a sealed secret kept, its bots", () => {
    const saved = server("files", "", {
      scope: { kind: "project", machineId: "devbox", projectId: "ada" },
      transport: { type: "stdio", command: "npx", args: ["-y", "@acme/files", "--root", "/srv/my docs"] },
      env: [{ kind: "secret", name: "TOKEN", sealedOn: [] }],
    });
    const draft = draftOf(saved);
    expect(draft).toMatchObject({ kind: "command", command: `npx -y @acme/files --root "/srv/my docs"`, values: [{ name: "TOKEN", keep: true }] });
    const built = toInput(draft, saved, ["files"]);
    expect(built.ok && built.input).toMatchObject({
      scope: saved.scope,
      transport: { type: "stdio", command: "npx", args: ["-y", "@acme/files", "--root", "/srv/my docs"] },
      env: [{ kind: "keep", name: "TOKEN" }],
    });
    expect(built.ok && "projects" in built.input).toBe(false);
  });

  it("takes an Authorization key as a token only, never typed as plain text, keeping one saved plain before", () => {
    const typed = { ...emptyDraft(), url: "https://a.example/mcp", values: [{ name: "Authorization", itemId: "", prefix: "Bearer ", plain: "tok" }] };
    expect(toInput(typed, null, [])).toEqual({ ok: false, problem: "Authorization is a key: paste it as a token." });
    const old = server("a", "https://a.example/mcp", { headers: [{ kind: "plain", name: "Authorization", value: "Bearer tok" }] });
    const kept = toInput(draftOf(old), old, ["a"]);
    expect(kept.ok && kept.input.headers).toEqual([{ kind: "plain", name: "Authorization", value: "Bearer tok" }]);
    expect(toInput({ ...draftOf(old), values: [{ name: "Authorization", itemId: "", prefix: "", plain: "other" }] }, old, ["a"]).ok).toBe(false);
    const vault = toInput({ ...typed, values: [{ name: "Authorization", itemId: "V1", prefix: "Bearer " }] }, null, []);
    expect(vault.ok && vault.input.headers).toEqual([{ kind: "vault", name: "Authorization", itemId: "V1", prefix: "Bearer " }]);
  });

  it("pastes a new value, shows a saved one as set, and keeps it when Replace is left empty", () => {
    const at = <T,>(list: ReadonlyArray<T>, i: number): T => {
      const v = list[i];
      if (v === undefined) throw new Error(`no value ${String(i)}`);
      return v;
    };
    const fresh = { ...emptyDraft(), url: "https://crm.example/mcp", values: [{ ...pasteValue("Authorization", "Bearer "), paste: " crm_tok\n" }, { ...pasteValue("X-Org", ""), plain: "acme" }] };
    expect(valueMode(at(fresh.values, 0))).toBe("paste");
    expect(valueMode(at(fresh.values, 1))).toBe("plain");
    const built = toInput(fresh, null, []);
    expect(built.ok && built.input.headers).toEqual([
      { kind: "paste", name: "Authorization", value: "crm_tok", prefix: "Bearer " },
      { kind: "plain", name: "X-Org", value: "acme" },
    ]);
    expect(requestOf(built.ok ? built.input : (null as never)).headers).toEqual([
      { kind: "paste", name: "Authorization", value: "crm_tok", prefix: "Bearer " },
      { kind: "plain", name: "X-Org", value: "acme" },
    ]);
    expect(toInput({ ...fresh, values: [pasteValue("Authorization", "Bearer ")] }, null, [])).toEqual({ ok: false, problem: "Paste Authorization's value." });
    expect(toInput({ ...fresh, values: [{ ...pasteValue("Authorization", ""), paste: "a\nb" }] }, null, []).ok).toBe(false);

    const saved = server("crm", "https://crm.example/mcp", { headers: [{ kind: "vault", name: "Authorization", itemId: "V9", prefix: "Bearer ", label: "crm Authorization" }] });
    const draft = draftOf(saved);
    expect(draft.values[0]).toEqual({ name: "Authorization", itemId: "V9", prefix: "Bearer ", label: "crm Authorization" });
    expect(valueMode(at(draft.values, 0))).toBe("set");
    // Replace, left empty: the saved token stays. Pasted: the new value goes, to the same header.
    const replacing = { ...draft, values: [{ ...at(draft.values, 0), paste: "" }] };
    expect(valueMode(at(replacing.values, 0))).toBe("paste");
    const kept = toInput(replacing, saved, ["crm"]);
    expect(kept.ok && kept.input.headers).toEqual([{ kind: "vault", name: "Authorization", itemId: "V9", prefix: "Bearer " }]);
    const replaced = toInput({ ...draft, values: [{ ...at(draft.values, 0), paste: "crm_new" }] }, saved, ["crm"]);
    expect(replaced.ok && replaced.input.headers).toEqual([{ kind: "paste", name: "Authorization", value: "crm_new", prefix: "Bearer " }]);
  });

  it("keeps an edited server's on or off and who gets it: a lead-only one stays the lead's", () => {
    const lead = { lead: true, writers: false, reviewers: false };
    const saved = server("mail", "https://mail.example/mcp", { enabled: false, roles: lead, integration: { readTools: ["list"] } });
    const built = toInput({ ...draftOf(saved), url: "https://mail.example/v2/mcp" }, saved, ["mail"]);
    expect(built.ok && built.input).toMatchObject({ enabled: false, roles: lead, integration: { readTools: ["list"] } });
    const fresh = toInput({ ...emptyDraft(), url: "https://mail.example/mcp" }, null, []);
    expect(fresh.ok && fresh.input).toMatchObject({ enabled: true, roles: { lead: true, writers: true, reviewers: true } });
  });

  it("turns a saved server on or off, keeping its bots, roles and values", () => {
    const lead = { lead: true, writers: false, reviewers: false };
    const saved = server("linear", "https://mcp.linear.app/mcp", { roles: lead, projects: [ada], headers: [{ kind: "vault", name: "Authorization", itemId: "V2", prefix: "Bearer " }] });
    expect(withEnabled(saved, false)).toMatchObject({ enabled: false, roles: lead, projects: [{ machineId: "devbox", projectId: "ada" }], headers: [{ kind: "vault", name: "Authorization", itemId: "V2", prefix: "Bearer " }] });
    expect("projects" in withEnabled(server("x", "https://x.example"), true)).toBe(false);
  });

  it("changes only the bots of a saved server", () => {
    const saved = server("linear", "https://mcp.linear.app/mcp", { headers: [{ kind: "vault", name: "Authorization", itemId: "V2", prefix: "Bearer " }], projects: [ada] });
    expect(withBots(saved, undefined)).toEqual({
      scope: TEAM,
      name: "linear",
      enabled: true,
      roles: saved.roles,
      transport: saved.transport,
      env: [],
      headers: [{ kind: "vault", name: "Authorization", itemId: "V2", prefix: "Bearer " }],
    });
    expect(withBots(saved, []).projects).toEqual([]);
  });
});
