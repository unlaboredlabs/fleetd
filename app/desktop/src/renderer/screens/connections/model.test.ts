import { describe, expect, it } from "vitest";
import type { McpServer } from "../../../shared/contracts";
import {
  draftOf,
  emptyDraft,
  movedFrom,
  movedLine,
  onForBots,
  pasteValue,
  toInput,
  valueMode,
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

describe("Connections", () => {

  it("shows a custom MCP's switch off for bots while it waits on a sign-in (F1868)", () => {
    const linear = server("linear", "https://mcp.linear.app/sse", { oauth: { status: "signed_out", issuer: "https://linear.app" } });
    expect(onForBots(linear)).toBe(false);
    expect(onForBots({ ...linear, oauth: signedIn })).toBe(true);
    // A Test that found a sign-in counts too, and a switch turned off stays off once signed in.
    expect(onForBots(server("a", "https://a.example"), { machineId: "devbox", result: { signIn: true } })).toBe(false);
    expect(onForBots({ ...linear, enabled: false, oauth: signedIn })).toBe(false);
  });

  it("edits a saved server as it is: its scope, a sealed secret kept, its bots", () => {
    const saved = server("files", "", {
      scope: { kind: "project", machineId: "devbox", projectId: "ada" },
      transport: { type: "stdio", command: "npx", args: ["-y", "@acme/files", "--root", "/srv/my docs"] },
      env: [{ kind: "secret", name: "TOKEN", sealedOn: [] }],
    });
    const draft = draftOf(saved);
    expect(draft).toMatchObject({ kind: "command", command: `npx -y @acme/files --root "/srv/my docs"`, values: [{ name: "TOKEN", keep: true, saved: true }] });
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
    expect(draft.values[0]).toEqual({ name: "Authorization", itemId: "V9", prefix: "Bearer ", label: "crm Authorization", saved: true });
    expect(valueMode(at(draft.values, 0))).toBe("set");
    // Replace, left empty: the saved token stays. Pasted: the new value goes, to the same header.
    const replacing = { ...draft, values: [{ ...at(draft.values, 0), paste: "" }] };
    expect(valueMode(at(replacing.values, 0))).toBe("paste");
    const kept = toInput(replacing, saved, ["crm"]);
    expect(kept.ok && kept.input.headers).toEqual([{ kind: "vault", name: "Authorization", itemId: "V9", prefix: "Bearer " }]);
    const replaced = toInput({ ...draft, values: [{ ...at(draft.values, 0), paste: "crm_new" }] }, saved, ["crm"]);
    expect(replaced.ok && replaced.input.headers).toEqual([{ kind: "paste", name: "Authorization", value: "crm_new", prefix: "Bearer " }]);
  });

  it("asks for a saved value again once the address or command changed, and says why", () => {
    const saved = server("crm", "https://crm.example/mcp", {
      headers: [
        { kind: "vault", name: "Authorization", itemId: "V9", prefix: "Bearer ", label: "crm Authorization" },
        { kind: "secret", name: "X-Key", sealedOn: [] },
        { kind: "plain", name: "X-Org", value: "acme" },
      ],
    });
    const draft = draftOf(saved);
    // The address as saved: every value stays, and nothing is said.
    expect(movedFrom(draft, saved)).toBe(false);
    expect(movedLine(draft, saved)).toBeNull();
    expect(draft.values.map((v) => valueMode(v, false))).toEqual(["set", "set", "plain"]);
    // Another address: the saved values are fields to paste in again; the plain one is as it was.
    const moved = { ...draft, url: "https://elsewhere.example/mcp" };
    expect(movedFrom(moved, saved)).toBe(true);
    expect(moved.values.map((v) => valueMode(v, true))).toEqual(["paste", "paste", "plain"]);
    expect(movedLine(moved, saved)).toBe("The address changed. A saved value stays with the address it was saved for: paste or pick it again.");
    expect(toInput(moved, saved, ["crm"])).toEqual({ ok: false, problem: "Paste Authorization's value again: the address changed." });
    // Pasted or picked again, each goes to the new address, and the line is gone. Nothing is sent as kept.
    const [token, key, org] = moved.values as [(typeof moved.values)[0], (typeof moved.values)[0], (typeof moved.values)[0]];
    const { saved: _s, ...picked } = token;
    const again = { ...moved, values: [picked, { ...key, paste: "key_new" }, org] };
    expect(movedLine(again, saved)).toBeNull();
    const built = toInput(again, saved, ["crm"]);
    expect(built.ok && built.input.headers).toEqual([
      { kind: "vault", name: "Authorization", itemId: "V9", prefix: "Bearer " },
      { kind: "paste", name: "X-Key", value: "key_new" },
      { kind: "plain", name: "X-Org", value: "acme" },
    ]);
    // Back at the saved address, they are set as before.
    expect(valueMode(token, movedFrom({ ...moved, url: " https://crm.example/mcp " }, saved))).toBe("set");

    // A command: its arguments count, quoted or not.
    const files = server("files", "", { transport: { type: "stdio", command: "npx", args: ["-y", "@acme/files", "--root", "/srv/my docs"] }, env: [{ kind: "secret", name: "TOKEN", sealedOn: [] }] });
    expect(movedFrom(draftOf(files), files)).toBe(false);
    expect(movedFrom({ ...draftOf(files), command: `npx  -y @acme/files --root '/srv/my docs'` }, files)).toBe(false);
    const other = { ...draftOf(files), command: "npx -y @acme/files --root /srv/other" };
    expect(movedLine(other, files)).toBe("The command changed. A saved value stays with the command it was saved for: paste or pick it again.");
    expect(toInput(other, files, ["files"])).toEqual({ ok: false, problem: "Paste TOKEN's value again: the command changed." });

    // A signed-in server's token stays behind too: it is saved without it, and the new address asks to sign in.
    const docs = server("docs", "https://docs.example/mcp", { oauth: signedIn, headers: [{ kind: "secret", name: "Authorization", sealedOn: [] }] });
    const same = toInput(draftOf(docs), docs, ["docs"]);
    expect(same.ok && same.input.headers).toEqual([{ kind: "keep", name: "Authorization" }]);
    const elsewhere = { ...draftOf(docs), url: "https://docs.example/v2/mcp" };
    expect(movedLine(elsewhere, docs)).toBe("The address changed: you sign in again at the new one.");
    const signedOut = toInput(elsewhere, docs, ["docs"]);
    expect(signedOut.ok && signedOut.input.headers).toEqual([]);
  });

  it("keeps an edited server's on or off and who gets it: a lead-only one stays the lead's", () => {
    const lead = { lead: true, writers: false, reviewers: false };
    const saved = server("mail", "https://mail.example/mcp", { enabled: false, roles: lead, integration: { readTools: ["list"] } });
    const built = toInput({ ...draftOf(saved), url: "https://mail.example/v2/mcp" }, saved, ["mail"]);
    expect(built.ok && built.input).toMatchObject({ enabled: false, roles: lead, integration: { readTools: ["list"] } });
    const fresh = toInput({ ...emptyDraft(), url: "https://mail.example/mcp" }, null, []);
    expect(fresh.ok && fresh.input).toMatchObject({ enabled: true, roles: { lead: true, writers: true, reviewers: true } });
  });
});
