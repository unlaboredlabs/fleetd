import sodium from "libsodium-wrappers";
import { beforeAll, describe, expect, it } from "vitest";
import { IPC } from "../shared/channels";
import type { CallOutcome } from "../shared/hub";
import { parseRequest } from "../shared/ipc";
import { authorizer, copyVaultField, proveHere, revealVaultItem, saveVaultItem, unlockVault, UNLOCKED_MS } from "./vault";

const ID = "V0123456789abcdef0123456789abcdef";
const CANARY = "canary-7Qx-not-a-real-secret";
let hubKeys: { publicKey: Uint8Array; privateKey: Uint8Array };

beforeAll(async () => {
  await sodium.ready;
  hubKeys = sodium.crypto_box_keypair();
});

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const openWithHub = (sealed: string): unknown => JSON.parse(sodium.to_string(sodium.crypto_box_seal_open(Buffer.from(sealed, "base64"), hubKeys.publicKey, hubKeys.privateKey)));

/** A hub that answers vault_status with its box key, seals reveals to the reply key, and records every input. */
const fakeHub = (stored: Record<string, string> = {}) => {
  const calls: Array<{ tool: string; input: unknown }> = [];
  const call = (tool: string, input: unknown): Promise<CallOutcome> => {
    calls.push({ tool, input });
    if (tool === "vault_status") return Promise.resolve({ ok: true, output: { hubBoxKey: b64(hubKeys.publicKey), locked: false } });
    if (tool === "vault_reveal") {
      const { fields, replyKey } = input as { fields: string[]; replyKey: string };
      const out = Object.fromEntries(fields.filter((f) => stored[f] !== undefined).map((f) => [f, stored[f]]));
      return Promise.resolve({ ok: true, output: { sealed: b64(sodium.crypto_box_seal(JSON.stringify(out), Buffer.from(replyKey, "base64"))) } });
    }
    return Promise.resolve({ ok: true, output: { item: { itemId: ID } } });
  };
  return { calls, call: call as never };
};

const clock = () => {
  let t = 1_000;
  return { now: () => t, tick: (ms: number) => (t += ms) };
};

describe("saving a vault item", () => {
  it("seals the typed fields to the hub's own key: no value leaves in the clear", async () => {
    const hub = fakeHub();
    const out = await saveVaultItem({ kind: "login", label: "Amazon", sites: ["amazon.com"], fields: { username: "sam", password: CANARY } }, hub.call);
    expect(out.ok).toBe(true);
    const save = hub.calls.find((c) => c.tool === "vault_save")?.input as Record<string, unknown>;
    expect(save).toMatchObject({ kind: "login", label: "Amazon", sites: ["amazon.com"] });
    expect(save).not.toHaveProperty("fields");
    expect(JSON.stringify(hub.calls)).not.toContain(CANARY);
    expect(openWithHub(save["sealed"] as string)).toEqual({ username: "sam", password: CANARY });
  });

  it("changes only the readable part when no field was typed, without asking for the key", async () => {
    const hub = fakeHub();
    await saveVaultItem({ itemId: ID, label: "Amazon (work)" }, hub.call);
    expect(hub.calls).toEqual([{ tool: "vault_save", input: { itemId: ID, label: "Amazon (work)" } }]);
  });

  it("seals the passphrase the same way to unlock", async () => {
    const hub = fakeHub();
    await unlockVault({ passphrase: CANARY }, hub.call);
    const unlock = hub.calls.find((c) => c.tool === "vault_unlock")?.input as { sealed: string };
    expect(JSON.stringify(hub.calls)).not.toContain(CANARY);
    expect(openWithHub(unlock.sealed)).toEqual({ passphrase: CANARY });
  });

  it("refuses at the IPC boundary what isn't a vault item's shape", () => {
    expect(parseRequest(IPC.vaultSave, ["hub", { kind: "login", fields: { password: "x" } }]).ok).toBe(true);
    expect(parseRequest(IPC.vaultSave, ["hub", { kind: "passport" }]).ok).toBe(false);
    expect(parseRequest(IPC.vaultSave, ["hub", { sealed: "abc" }]).ok).toBe(false);
    expect(parseRequest(IPC.vaultReveal, ["hub", { itemId: "nope", label: "x", fields: ["password"] }]).ok).toBe(false);
  });
});

describe("the computer's own check", () => {
  /** A Mac whose dialog answers as `auth` does, and a confirm that would say yes, counted. */
  const mac = (auth: () => Promise<void>) => {
    const asked = { auth: [] as string[], confirm: 0 };
    const prove = proveHere({ platform: "darwin", ownerAuth: (what) => (asked.auth.push(what), auth()), confirm: () => (asked.confirm++, Promise.resolve(true)) });
    return { asked, prove };
  };

  it("on a Mac is always macOS's dialog: no state of Touch ID hands the answer to a confirm", async () => {
    // What macOS says when its dialog can't pass, as Electron hands it on: Touch ID locked after too many wrong
    // fingers, none enrolled, no Touch ID on this Mac, an account with no password, and an error with no words.
    for (const reason of ["Biometry is locked out.", "No identities are enrolled.", "Biometry is not available on this device.", "Passcode not set.", ""]) {
      const m = mac(() => Promise.reject(new Error(reason)));
      const proof = await m.prove("show Amazon");
      expect(proof.ok).toBe(false);
      expect(m.asked).toEqual({ auth: ["show Amazon"], confirm: 0 });
      expect((proof as { why?: string }).why).toBe(reason === "" ? "Your Mac couldn't confirm it's you." : `Your Mac couldn't confirm it's you (${reason.slice(0, -1)}).`);
    }
    const passed = mac(() => Promise.resolve());
    expect(await passed.prove("copy Amazon's password")).toEqual({ ok: true });
    expect(passed.asked.confirm).toBe(0);
  });

  it("says nothing after a cancel, the person's or macOS's, in either spelling", async () => {
    for (const reason of ["Authentication canceled.", "Authentication cancelled.", "Canceled by user.", "UI canceled by system."]) {
      expect(await mac(() => Promise.reject(new Error(reason))).prove("show Amazon")).toEqual({ ok: false });
    }
  });

  it("elsewhere is one native confirm, and macOS's dialog is never asked for", async () => {
    for (const platform of ["linux", "win32"]) {
      for (const yes of [true, false]) {
        let auth = 0;
        const prove = proveHere({ platform, ownerAuth: () => (auth++, Promise.resolve()), confirm: () => Promise.resolve(yes) });
        expect(await prove("show Amazon")).toEqual({ ok: yes });
        expect(auth).toBe(0);
      }
    }
  });

  it("a check that couldn't be made shows nothing and says why; the hub is never asked", async () => {
    const hub = fakeHub({ password: CANARY });
    const authorize = authorizer({ now: () => 0, prove: mac(() => Promise.reject(new Error("Biometry is locked out."))).prove });
    const out = await revealVaultItem({ itemId: ID, label: "Amazon", fields: ["password"] }, hub.call, authorize, "hub");
    expect(out).toEqual({ ok: false, error: { code: "failed", message: "Your Mac couldn't confirm it's you (Biometry is locked out)." } });
    const later: Array<() => void> = [];
    const ports = { readClipboard: () => Promise.resolve(""), writeClipboard: () => Promise.reject(new Error("copied")), later: (fn: () => void) => void later.push(fn) };
    expect(await copyVaultField({ itemId: ID, label: "Amazon's password", field: "password" }, hub.call, authorize, "hub", ports)).toMatchObject({ ok: false, error: { code: "failed" } });
    expect(hub.calls).toEqual([]);
    // One that didn't pass covers nothing: the next try asks again.
    let asked = 0;
    const again = authorizer({ now: () => 0, prove: () => (asked++, Promise.resolve({ ok: false, why: "no" })) });
    await revealVaultItem({ itemId: ID, label: "Amazon", fields: ["password"] }, hub.call, again, "hub");
    await revealVaultItem({ itemId: ID, label: "Amazon", fields: ["password"] }, hub.call, again, "hub");
    expect(asked).toBe(2);
  });
});

describe("revealing and copying", () => {
  it("asks first: refused, the hub is never asked; passed, the fields open with a one-time key", async () => {
    const hub = fakeHub({ password: CANARY, username: "sam" });
    const c = clock();
    let asked = 0;
    let answer = false;
    const authorize = authorizer({ now: c.now, prove: () => (asked++, Promise.resolve({ ok: answer })) });
    const refused = await revealVaultItem({ itemId: ID, label: "Amazon", fields: ["password"] }, hub.call, authorize, "hub");
    expect(refused).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(hub.calls).toEqual([]);
    answer = true;
    expect(await revealVaultItem({ itemId: ID, label: "Amazon", fields: ["password", "username"] }, hub.call, authorize, "hub")).toEqual({ ok: true, fields: { password: CANARY, username: "sam" } });
    const replyKey = (hub.calls[0]?.input as { replyKey: string }).replyKey;
    expect(Buffer.from(replyKey, "base64")).toHaveLength(32);
    expect(asked).toBe(2);
    // The same item within 30 s doesn't ask again; another item, or later, does.
    await revealVaultItem({ itemId: ID, label: "Amazon", fields: ["password"] }, hub.call, authorize, "hub");
    expect(asked).toBe(2);
    await revealVaultItem({ itemId: "V1123456789abcdef0123456789abcdef", label: "Other", fields: ["password"] }, hub.call, authorize, "hub");
    expect(asked).toBe(3);
    c.tick(UNLOCKED_MS + 1);
    await revealVaultItem({ itemId: ID, label: "Amazon", fields: ["password"] }, hub.call, authorize, "hub");
    expect(asked).toBe(4);
  });

  it("copies in main and empties the clipboard a minute later, unless something else was copied since", async () => {
    const hub = fakeHub({ password: CANARY, month: "04", year: "2028" });
    let clip = "";
    const later: Array<() => void> = [];
    const ports = { readClipboard: () => Promise.resolve(clip), writeClipboard: (t: string) => ((clip = t), Promise.resolve()), later: (fn: () => void) => void later.push(fn) };
    const authorize = authorizer({ now: () => 0, prove: () => Promise.resolve({ ok: true }) });
    expect(await copyVaultField({ itemId: ID, label: "Amazon's password", field: "password" }, hub.call, authorize, "hub", ports)).toEqual({ ok: true });
    expect(clip).toBe(CANARY);
    later.shift()?.();
    await Promise.resolve();
    expect(clip).toBe("");
    await copyVaultField({ itemId: ID, label: "Visa's expiry", field: "expiry" }, hub.call, authorize, "hub", ports);
    expect(clip).toBe("04/28");
    clip = "something else";
    later.shift()?.();
    await Promise.resolve();
    expect(clip).toBe("something else");
  });
});
