// The cloud reads fleetd's rollout out of the release's rollout.signed (src/fleetd_build.ts `readRollout`), checked
// with this version's own check: the build it sends the teams' machines to and the build number it names come from a
// file fleetd's release key signed, or from what it read before. The keys here are made for the test.
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { expect, test } from "bun:test";
import { RELEASE_CERTS } from "fleetd/update/signed";
import type { Service } from "../src/area.ts";
import { pinBuild, ROLLOUT_URL, readRollout } from "../src/fleetd_build.ts";
import { nodeUpdates, pinOrBefore, rolloutAmong } from "../src/machines/node_update.ts";
import { database, instance } from "./harness.ts";
import { NOW } from "./link/fixtures.ts";

const key = () => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { private: pair.privateKey, cert: pair.publicKey.export({ type: "spki", format: "pem" }) as string };
};
const OURS = key();
const OTHER = key();

/** A signed file as fleetd's .github/release/sign.sh writes one: the first line, the signature, the JSON's bytes. */
function signed(json: string, by: KeyObject, kind = "rollout"): Uint8Array {
  const head = `fleetd ${kind} v1\n`;
  const signature = sign("sha256", Buffer.from(head + json), by).toString("base64");
  return new TextEncoder().encode(`${head}${signature}\n${json}`);
}

const COMMIT = "c".repeat(40);
const build = (n: number, commit = COMMIT) => ({
  build: `0.9.${n}`,
  version: `0.9.${n}+20261224.${commit.slice(0, 7)}`,
  commit,
  sha256: { "fleetd-bun-linux-x64": "a".repeat(64), "fleetd-bun-darwin-arm64": "b".repeat(64) },
});
const rollout = (n: number, serial = n) => `${JSON.stringify({ serial, builds: [build(n)] }, null, 2)}\n`;

/** A fetch that answers every address with what `file` gives now (undefined: 404), and keeps what was asked. */
function feed(file: () => Uint8Array | string | undefined) {
  const asked: string[] = [];
  const fetcher = (async (url: string | URL | Request) => {
    asked.push(String(url));
    const body = file();
    return body === undefined ? new Response("Not Found", { status: 404 }) : new Response(body);
  }) as typeof fetch;
  return { asked, fetcher };
}

/** One read by a reader of its own, which has read no rollout before. */
const read = (file: Uint8Array | string | undefined, certs: readonly string[] = [OURS.cert]) => readRollout(1_000, feed(() => file).fetcher, ROLLOUT_URL, certs, { serial: 0 });

test("the rollout is the JSON of rollout.signed, and rollout.json is never asked for", async () => {
  const json = rollout(820);
  const { asked, fetcher } = feed(() => signed(json, OURS.private));
  expect(await readRollout(1_000, fetcher, undefined, [OURS.cert], { serial: 0 })).toEqual(JSON.parse(json));
  expect(asked).toEqual(["https://github.com/unlaboredlabs/fleetd/releases/download/edge/rollout.signed"]);
});

test("a file fleetd's release key didn't sign is no rollout", async () => {
  const json = rollout(820);
  const good = signed(json, OURS.private);
  const changed = good.slice();
  changed[changed.length - 20] = (changed[changed.length - 20] as number) ^ 1;
  const refused = "isn't signed by fleetd's release key";
  await expect(read(signed(json, OTHER.private))).rejects.toThrow(refused);
  await expect(read(changed)).rejects.toThrow(refused);
  await expect(read(signed(json, OURS.private, "release"))).rejects.toThrow("isn't a signed rollout file");
  await expect(read(json)).rejects.toThrow("isn't a signed rollout file");
  await expect(read("")).rejects.toThrow("isn't a signed rollout file");
  await expect(read(undefined)).rejects.toThrow("rollout.signed answered 404");
  // Signed, and not JSON.
  await expect(read(signed("{", OURS.private))).rejects.toThrow();
  // A second key in the list signs too: how fleetd changes its key.
  expect(await read(signed(json, OTHER.private), [OURS.cert, OTHER.cert])).toEqual(JSON.parse(json));
});

test("left to itself it checks against the certificates this version's programs hold", async () => {
  expect(RELEASE_CERTS.length).toBeGreaterThan(0);
  const { fetcher } = feed(() => signed(rollout(820), OURS.private));
  await expect(readRollout(1_000, fetcher)).rejects.toThrow("isn't signed by fleetd's release key");
});

test("the machines' build stays the last one read from a signed rollout while the file isn't fleetd's", async () => {
  const clock = { at: 1_000_000, now: () => clock.at };
  let file: Uint8Array | string | undefined = signed(rollout(820), OURS.private);
  const { fetcher } = feed(() => file);
  const u = nodeUpdates({ clock } as unknown as Service);
  const newest = { serial: 0 };
  u.source = async () => pinOrBefore(await readRollout(1_000, fetcher, ROLLOUT_URL, [OURS.cert], newest), COMMIT, async () => false);
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (line: string) => void warned.push(line);
  try {
    expect((await u.target())?.build).toBe("0.9.820");
    // Each read below is past the minute an answer is kept.
    for (const bad of [signed(rollout(900), OTHER.private), rollout(900), undefined]) {
      clock.at += 61_000;
      file = bad;
      expect((await u.target())?.build).toBe("0.9.820");
    }
    expect(warned).toHaveLength(3);
    expect(warned[0]).toStartWith("node update: fleetd's rollout wasn't read: ");
    expect(warned[0]).toContain("rollout.signed isn't signed by fleetd's release key");
    clock.at += 61_000;
    file = signed(rollout(821), OURS.private);
    expect((await u.target())?.build).toBe("0.9.821");
  } finally {
    console.warn = warn;
  }
});

test("an older signed rollout than one already read is no rollout: a pull or a halt that was read stays", async () => {
  const listed = (serial: number, more: Record<string, string> = {}) => signed(`${JSON.stringify({ serial, builds: [{ ...build(820), ...more }] })}\n`, OURS.private);
  const clock = { at: 1_000_000, now: () => clock.at };
  let file = listed(2000, { pulledAt: "2026-12-24T11:00:00Z" });
  const { fetcher } = feed(() => file);
  const u = nodeUpdates({ clock } as unknown as Service);
  // As the service reads it: with the process's own memory of the newest serial.
  u.source = async () => pinOrBefore(await readRollout(1_000, fetcher, ROLLOUT_URL, [OURS.cert]), COMMIT, async () => false);
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (line: string) => void warned.push(line);
  const next = async () => {
    clock.at += 61_000;
    const target = await u.target();
    return [target?.build, target?.held];
  };
  try {
    expect(await next()).toEqual(["0.9.820", "pulled"]);
    // The rollout from before the pull, signed as well, and one from before serials: the pull stays.
    for (const older of [listed(1000), signed(`${JSON.stringify({ builds: [build(820)] })}\n`, OURS.private)]) {
      file = older;
      expect(await next()).toEqual(["0.9.820", "pulled"]);
    }
    expect(warned).toEqual([
      expect.stringContaining("fleetd's rollout wasn't read: Error: rollout.signed is an older rollout (serial 1000) than the one read before (serial 2000)"),
      expect.stringContaining("rollout.signed is an older rollout (serial 0) than the one read before (serial 2000)"),
    ]);
    // The same halt: the build held, and the older rollout doesn't let it go.
    file = listed(2500, { haltedAt: "2026-12-24T12:00:00Z" });
    const halted = await next();
    expect(halted[1]).toBeDefined();
    file = listed(2000);
    expect(await next()).toEqual(halted);
    // The same rollout read again is taken, and a newer one that resumes the build lets it go.
    file = listed(2500, { haltedAt: "2026-12-24T12:00:00Z" });
    expect(await next()).toEqual(halted);
    file = listed(3000);
    expect(await next()).toEqual(["0.9.820", undefined]);
    expect(warned).toHaveLength(3);
    // Every reader of the process reads past the same serial; one with a memory of its own starts from none.
    await expect(readRollout(1_000, fetcher, ROLLOUT_URL, [OURS.cert])).resolves.toBeDefined();
    file = listed(2999);
    await expect(readRollout(1_000, fetcher, ROLLOUT_URL, [OURS.cert])).rejects.toThrow("is an older rollout (serial 2999) than the one read before (serial 3000)");
    await expect(readRollout(1_000, fetcher, ROLLOUT_URL, [OURS.cert], { serial: 0 })).resolves.toBeDefined();
  } finally {
    console.warn = warn;
  }
});

test("an instance that has just started takes no older signed rollout than another instance read: a pull stays through a deploy", async () => {
  const listed = (serial: number, more: Record<string, string> = {}) => signed(`${JSON.stringify({ serial, builds: [{ ...build(820), ...more }] })}\n`, OURS.private);
  const db = await database();
  const stopped = { at: NOW, now: () => stopped.at };
  const one = await instance(db, "one", { clock: stopped });
  const two = await instance(db, "two", { clock: stopped });
  let file = listed(2000, { pulledAt: "2026-12-24T11:00:00Z" });
  const { fetcher } = feed(() => file);
  // Each instance as a process of its own that has read no rollout yet, as after a restart.
  const reader = (i: typeof one) => {
    const u = nodeUpdates(i.service);
    u.source = async () => pinOrBefore(await rolloutAmong(i.service, 1_000, fetcher, ROLLOUT_URL, [OURS.cert], { serial: 0 }), COMMIT, async () => false);
    return u;
  };
  const noted = async () => (await db.admin<{ serial: string }[]>`select serial from rollout_read`).map((r) => Number(r.serial));
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (line: string) => void warned.push(line);
  try {
    expect(await noted()).toEqual([]);
    expect(await reader(one).target()).toMatchObject({ build: "0.9.820", held: "pulled" });
    expect(await noted()).toEqual([2000]);
    // The rollout from before the pull, signed as well, at an instance that starts now: no build to send anyone to.
    file = listed(1000);
    const second = reader(two);
    expect(await second.target()).toBeUndefined();
    expect(warned).toEqual([expect.stringContaining("rollout.signed is an older rollout (serial 1000) than the one read before (serial 2000)")]);
    expect(await noted()).toEqual([2000]);
    // The rollout the first read: the pull, here too. A newer one that puts the build back lets it go, and raises the row.
    file = listed(2000, { pulledAt: "2026-12-24T11:00:00Z" });
    expect(await second.target()).toMatchObject({ build: "0.9.820", held: "pulled" });
    file = listed(2001);
    stopped.at += 61_000;
    const back = await second.target();
    expect([back?.build, back?.held]).toEqual(["0.9.820", undefined]);
    expect(await noted()).toEqual([2001]);
    expect(warned).toHaveLength(1);
    // A rollout whose serial can't be noted is not taken: the answer before stays.
    await expect(
      readRollout(1_000, fetcher, ROLLOUT_URL, [OURS.cert], { serial: 0 }, async () => {
        throw new Error("the database is away");
      }),
    ).rejects.toThrow("the database is away");
  } finally {
    console.warn = warn;
    await Promise.all([one.stop(), two.stop()]);
    await db.drop();
  }
});

test("the build number the cloud names comes from the signed rollout only", async () => {
  let now = 0;
  let file: Uint8Array | string = rollout(820);
  const { asked, fetcher } = feed(() => file);
  const pin = pinBuild(COMMIT, () => now, fetcher);
  const looked = async (times: number) => {
    for (let i = 0; i < 200 && asked.length < times; i++) await Bun.sleep(5);
    await Bun.sleep(20);
  };
  await looked(1);
  expect(pin.get()).toBeUndefined();
  // The real list refuses the test's key: nothing but fleetd's own signs a build's number.
  file = signed(rollout(820), OURS.private);
  now += 60_000;
  expect(pin.get()).toBeUndefined();
  await looked(2);
  expect(pin.get()).toBeUndefined();
  expect(new Set(asked)).toEqual(new Set([ROLLOUT_URL]));
});
