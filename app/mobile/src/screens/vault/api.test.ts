// The vault's calls over a fake hub: what crosses is sealed, to the hub's key on the way in and to a one-time key on
// the way out, and nothing of a value is kept.
import { randomBytes } from "node:crypto";
import nacl from "tweetnacl";
import { describe, expect, it, vi } from "vitest";

/** Every key pair the code makes, to check each one-time secret key was wiped. */
const made: Uint8Array[] = [];
vi.mock("expo-crypto", () => ({
  getRandomBytes: (n: number) => {
    const bytes = new Uint8Array(randomBytes(n));
    made.push(bytes);
    return bytes;
  },
}));

const { reveal, saveItem, sealToHub } = await import("./api");
const { openSealed, seal, toBase64, fromBase64, utf8, utf8Encode, keyPairOf } = await import("../../seal");

const HUB = keyPairOf(new Uint8Array(randomBytes(32)));
const STATUS = { hubBoxKey: toBase64(HUB.publicKey), locked: false };
const SUMMARY = { itemId: "V1", kind: "card", scope: "hub", label: "Visa", meta: { brand: "visa", last4: "4242" }, createdMs: 1, updatedMs: 1, updatedBy: "human:phone", version: 1, canEdit: true, canReveal: true };

/** A hub that answers each tool from `answers`, recording what it was called with. */
const fake = (answers: Record<string, (input: Record<string, unknown>) => unknown>) => {
  const calls: Array<{ tool: string; input: Record<string, unknown>; timeoutMs: number | undefined }> = [];
  return {
    calls,
    hub: {
      call: async (tool: string, input: unknown, timeoutMs?: number) => {
        calls.push({ tool, input: input as Record<string, unknown>, timeoutMs });
        const answer = answers[tool];
        if (answer === undefined) return { ok: false as const, error: { code: "not_found", message: `no ${tool}` } };
        const out = answer(input as Record<string, unknown>);
        return out instanceof Error ? { ok: false as const, error: { code: "failed", message: out.message, reason: out.name } } : { ok: true as const, output: out };
      },
    },
  };
};

const opened = (sealed: string): unknown => JSON.parse(utf8(openSealed(fromBase64(sealed)!, HUB)!)!);

describe("saving an item", () => {
  it("seals the typed fields to the hub's key and sends nothing of them in the clear", async () => {
    const { hub, calls } = fake({ vault_status: () => STATUS, vault_save: () => ({ item: SUMMARY }) });
    const fields = { number: "4242424242424242", month: "04", year: "28", cvc: "123" };
    const r = await saveItem(hub, { kind: "card", label: "Visa", fields });
    expect(r).toEqual({ ok: true, value: SUMMARY });
    const save = calls.find((c) => c.tool === "vault_save")!;
    expect(save.input).toEqual({ kind: "card", label: "Visa", sealed: expect.any(String) });
    expect(JSON.stringify(save.input)).not.toContain("4242424242424242");
    expect(opened(save.input.sealed as string)).toEqual(fields);
  });

  it("seals a cleared field as empty, which the hub's merge takes away", async () => {
    const { hub, calls } = fake({ vault_status: () => STATUS, vault_save: () => ({ item: SUMMARY }) });
    await saveItem(hub, { itemId: "V1", kind: "address", label: "Home", sites: [], fields: { line2: "" } });
    expect(opened(calls.find((c) => c.tool === "vault_save")!.input.sealed as string)).toEqual({ line2: "" });
  });

  it("names no scope for a login, card or address, nor for a change: never the person's own or the hub's", async () => {
    const { hub, calls } = fake({ vault_status: () => STATUS, vault_save: () => ({ item: SUMMARY }) });
    const p1 = { machineId: "devbox", projectId: "p1" };
    // A card added from a project's Payments goes to the team vault too.
    await saveItem(hub, { kind: "card", project: p1, label: "Visa", fields: { number: "4242424242424242" } });
    await saveItem(hub, { kind: "login", label: "Shop", sites: ["shop.example"], fields: { password: "p" } });
    await saveItem(hub, { itemId: "V2", kind: "env", project: p1, label: "K", fields: { value: "w" } });
    const saves = calls.filter((c) => c.tool === "vault_save").map((c) => c.input);
    expect(saves).toHaveLength(3);
    for (const s of saves) {
      expect(s).not.toHaveProperty("scope");
      expect(s).not.toHaveProperty("projectId");
    }
  });

  it("refuses while the vault is locked, before anything is sealed", async () => {
    const { hub, calls } = fake({ vault_status: () => ({ ...STATUS, locked: true }) });
    const r = await saveItem(hub, { kind: "login", label: "x", fields: { password: "p" } });
    expect(r).toMatchObject({ ok: false, error: { message: expect.stringMatching(/locked/u) } });
    expect(calls.map((c) => c.tool)).toEqual(["vault_status"]);
  });

  it("wipes the one-time key it sealed with", () => {
    made.length = 0;
    expect(sealToHub({ a: "b" }, STATUS.hubBoxKey)).not.toBeNull();
    expect(made).toHaveLength(1);
    expect(made[0]!.every((b) => b === 0)).toBe(true);
    expect(sealToHub({ a: "b" }, "short")).toBeNull();
  });
});

describe("revealing", () => {
  it("opens fields the hub sealed to a key made for this reveal, and wipes that key", async () => {
    made.length = 0;
    const { hub, calls } = fake({
      vault_reveal: (input) => ({ sealed: toBase64(seal(utf8Encode(JSON.stringify({ password: "pässwörd ✓" })), fromBase64(input.replyKey as string)!)) }),
    });
    const r = await reveal(hub, "V1", ["password"]);
    expect(r).toEqual({ ok: true, value: { password: "pässwörd ✓" } });
    expect(calls[0]!.input).toEqual({ itemId: "V1", fields: ["password"], replyKey: expect.any(String) });
    expect(made.every((k) => k.every((b) => b === 0))).toBe(true);
  });

  it("says so when the answer isn't a box for this phone", async () => {
    const other = nacl.box.keyPair();
    const { hub } = fake({ vault_reveal: () => ({ sealed: toBase64(seal(utf8Encode("{}"), other.publicKey)) }) });
    expect(await reveal(hub, "V1", ["password"])).toMatchObject({ ok: false, error: { message: expect.stringMatching(/didn't open/u) } });
    const { hub: garbled } = fake({ vault_reveal: () => ({ sealed: "!!" }) });
    expect(await reveal(garbled, "V1", ["password"])).toMatchObject({ ok: false });
  });
});
