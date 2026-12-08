// A bot's saved browser sign-ins in the workspace (src/hub/browser/signins.ts): a browser session's machine gets them
// sealed to its own box key, saves sealed to the workspace's, merged per cookie with the newest winning; sealed at rest
// under the vault's key and bound to the bot; forgetting them moves the bot's epoch on, so an older session's save is
// dropped; a key rotation rewraps them; the bot's settings say whether it has any, never what.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { forgetSignins, registerLeadCalls, signinsEpoch, signinsKept } from "../src/hub/browser/signins.ts";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { ToolError } from "../src/shared/errors.ts";
import { emptySignins, mergeSignins, type SavedCookie, type SavedSignins, TOMBSTONE_MS } from "../src/shared/signins.ts";
import { vault } from "../src/hub/vault/index.ts";
import { M, OTHER, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";

let k: VaultHub;
const lead: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/p1", agent: { kind: "lead" }, threadId: "t-lead", via: M };
const SECRET = "planted-cookie-5e1f";

beforeEach(async () => {
  k = vaultHub();
  await k.v.load();
  registerLeadCalls(k.hub);
});
afterEach(() => k.done());

const cookie = (name: string, value: string, at: number, extra: Partial<SavedCookie> = {}): SavedCookie => ({
  name,
  value,
  domain: "shop.example",
  path: "/",
  expires: -1,
  httpOnly: true,
  secure: true,
  at,
  ...extra,
});
const setOf = (cookies: SavedCookie[], origins: SavedSignins["origins"] = []): SavedSignins => ({ v: 1, cookies, gone: [], origins });

type Got = { sealTo: string; epoch: number; sealed?: string; held?: string };
const get = async (caller: LeadCaller = lead) => (await leadCalls(k.hub).handler("browser_signins_get")!(caller, { op: "browser_signins_get" } as never)) as Got;
const put = async (set: SavedSignins, epoch = 0, caller: LeadCaller = lead) =>
  (await leadCalls(k.hub).handler("browser_signins_put")!(caller, { op: "browser_signins_put", epoch, sealed: k.sealToHub(set) } as never)) as {
    saved: boolean;
    cookies: number;
    stale?: true;
  };
const opened = (got: Got): SavedSignins => JSON.parse(k.open(got.sealed!));
const stored = () => k.hub.db.all<{ sealed: Uint8Array | null; key_id: string | null; epoch: number; cookies: number }>("SELECT sealed, key_id, epoch, cookies FROM browser_signins");
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ToolError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
};

test("a save goes in sealed under the vault's key, and comes back sealed to the asking machine, for its bot alone", async () => {
  const first = await get();
  expect(first).toEqual({ sealTo: Buffer.from(k.hubPub()).toString("base64"), epoch: 0 });
  expect(signinsKept(k.hub, PROJECT)).toBe(false);
  const set = setOf([cookie("sid", SECRET, 1000)], [{ origin: "https://shop.example", items: [["token", "planted-token"]], at: 1000 }]);
  expect(await put(set)).toEqual({ saved: true, cookies: 1 });
  expect(signinsKept(k.hub, PROJECT)).toBe(true);
  // At rest: sealed, never the value.
  const [row] = stored();
  expect(row!.key_id).toBeTruthy();
  expect(Buffer.from(row!.sealed!).toString("latin1")).not.toContain(SECRET);
  const got = await get();
  expect(JSON.stringify({ ...got, sealed: undefined })).not.toContain(SECRET);
  expect(opened(got)).toEqual(set);
  // Another bot has none; a person, or a caller with no machine, gets nothing.
  const other = await get({ ...lead, projectRef: OTHER, by: "lead:devbox/p2" });
  expect(other.sealed).toBeUndefined();
  expect(signinsKept(k.hub, OTHER)).toBe(false);
  expect((await refused(get({ ...lead, agent: { kind: "person" } as never }))).code).toBe("forbidden");
  expect((await refused(put(set, 0, { ...lead, agent: { kind: "person" } as never }))).code).toBe("forbidden");
  const { via: _via, ...noMachine } = lead;
  expect((await get(noMachine as LeadCaller)).sealed).toBeUndefined();
  // A blob moved to another bot's row doesn't open there.
  k.hub.db.conn.query("INSERT INTO browser_signins SELECT machine_id, 'p2', sealed, key_id, version, epoch, cookies, bytes, updated_ms FROM browser_signins").run();
  expect((await get({ ...lead, projectRef: OTHER })).sealed).toBeUndefined();
});

test("forgetting moves the bot's epoch on: its set goes, an older session's save is dropped, a new one's goes in", async () => {
  await put(setOf([cookie("sid", SECRET, 1000)]));
  forgetSignins(k.hub, PROJECT);
  expect(signinsEpoch(k.hub, PROJECT)).toBe(1);
  expect(signinsKept(k.hub, PROJECT)).toBe(false);
  expect(await get()).toEqual({ sealTo: expect.any(String), epoch: 1 });
  expect(await put(setOf([cookie("sid", SECRET, 2000)]), 0)).toEqual({ saved: false, cookies: 0, stale: true });
  expect(stored()[0]!.sealed).toBeNull();
  expect(await put(setOf([cookie("sid", "fresh", 3000)]), 1)).toEqual({ saved: true, cookies: 1 });
  expect(opened(await get()).cookies.map((c) => c.value)).toEqual(["fresh"]);
  // Forgetting a bot that never saved any starts its epoch too, so a kept profile from before isn't imported.
  forgetSignins(k.hub, OTHER);
  expect(signinsEpoch(k.hub, OTHER)).toBe(1);
  // The settings' word: none now, whatever the node says of a profile from before.
  forgetSignins(k.hub, PROJECT);
  expect(signinsKept(k.hub, PROJECT)).toBe(false);
});

test("the merge: tombstones, what ran out, and the newest of a site's storage", () => {
  const now = 5000;
  const stored = setOf([cookie("a", "1", 100), cookie("b", "1", 100), cookie("old", "1", 100, { expires: 1 })], [{ origin: "https://shop.example", items: [["k", "old"]], at: 100 }]);
  const incoming: SavedSignins = {
    v: 1,
    cookies: [cookie("c", "1", 300)],
    gone: [
      { name: "a", domain: "shop.example", path: "/", at: 200 },
      { name: "b", domain: "shop.example", path: "/", at: 50 },
    ],
    origins: [{ origin: "https://shop.example", items: [["k", "new"]], at: 300 }],
  };
  const merged = mergeSignins(stored, incoming, now);
  expect(merged.cookies.map((c) => c.name).sort()).toEqual(["b", "c"]);
  expect(merged.gone.map((g) => g.name)).toEqual(["a"]);
  expect(merged.origins).toEqual([{ origin: "https://shop.example", items: [["k", "new"]], at: 300 }]);
  // A sign-out older than the tombstone's life is let go.
  expect(mergeSignins(undefined, incoming, 200 + TOMBSTONE_MS).gone).toEqual([]);
  expect(mergeSignins(undefined, emptySignins(), now)).toEqual(emptySignins());
});


test("with the vault locked, a bot that has sign-ins is told they are held, not that it has none; one with none is told nothing more", async () => {
  await put(setOf([cookie("sid", SECRET, 1000)]));
  const keys = vault(k.hub).keys;
  Object.defineProperty(keys, "locked", { get: () => true, configurable: true });
  try {
    const got = await get();
    expect(got).toEqual({ sealTo: Buffer.from(k.hubPub()).toString("base64"), epoch: 0, held: "the workspace's vault is locked" });
    expect(await put(setOf([cookie("sid", "newer", 2000)]))).toEqual({ saved: false, cookies: 0 });
    expect(await get({ ...lead, projectRef: OTHER, by: "lead:devbox/p2" })).toEqual({ sealTo: Buffer.from(k.hubPub()).toString("base64"), epoch: 0 });
  } finally {
    delete (keys as { locked?: boolean }).locked;
  }
  expect(opened(await get()).cookies.map((c) => c.value)).toEqual([SECRET]);
});
