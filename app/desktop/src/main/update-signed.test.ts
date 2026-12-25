// What the AppImage installs of what it downloaded: only a file whose SHA-256 fleetd's signed rollout lists for the
// version the feed named. Each rule on a feed that stands in for the release, signed with a key made here; fleetd's
// own key is never in a test.
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkDownload, installOnlyChecked, LINUX_APP, listedSums, NOT_LISTED, NOT_REACHED, NOT_SIGNED, sha256, sha256Now } from "./update-signed";

type Key = { key: KeyObject; cert: string };
const testKey = (): Key => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { key: privateKey, cert: String(publicKey.export({ type: "spki", format: "pem" })) };
};
const KEY = testKey();
const NEXT = testKey();
const OTHER = testKey();

/** A signed file as sign.sh writes one: the kind's line, the signature over that line and the JSON, the JSON. */
const signFile = (kind: "release" | "rollout", json: string, by: Key): Uint8Array => {
  const head = `fleetd ${kind} v1\n`;
  return Buffer.concat([Buffer.from(head), Buffer.from(`${sign("sha256", Buffer.from(head + json), by.key).toString("base64")}\n`), Buffer.from(json)]);
};
const sumOf = (bytes: string): string => createHash("sha256").update(bytes).digest("hex");

const VERSION = "0.9.843+20261225.f64ee04";
const APP = "the AppImage of 0.9.843";
/** A rollout as rollout.ts writes one: the two newest builds carry the same app, the one before another. */
const rollout = (sum: string = sumOf(APP)): string =>
  JSON.stringify({
    serial: 7,
    builds: [
      { build: "0.9.845", version: "0.9.845+20261225.aaaaaaa", appVersion: VERSION, appSha256: { [LINUX_APP]: sum } },
      { build: "0.9.843", version: VERSION, appVersion: VERSION, appSha256: { [LINUX_APP]: sum } },
      { build: "0.9.840", version: "0.9.840+20261224.bbbbbbb", appVersion: "0.9.840+20261224.bbbbbbb", appSha256: { [LINUX_APP]: sumOf("the AppImage of 0.9.840") } },
      { build: "0.9.823", version: "0.9.823+20261224.ccccccc" },
    ],
  });

const FEED = "https://releases.test/edge";
const dir = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "update-signed-"));
let files = 0;
const download = (bytes: string = APP): string => {
  const path = join(dir, `download-${files++}.AppImage`);
  writeFileSync(path, bytes);
  return path;
};
/** The release, as the files it holds: what was asked of it, in order. */
const feed = (held: Record<string, Uint8Array | string>): typeof fetch & { asked: string[] } => {
  const asked: string[] = [];
  const get = (url: string): Promise<Response> => {
    asked.push(url);
    const file = held[url.slice(FEED.length + 1)];
    return Promise.resolve(file === undefined ? new Response("Not Found", { status: 404 }) : new Response(file));
  };
  return Object.assign(get as unknown as typeof fetch, { asked });
};
const signed = (json: string = rollout(), by: Key = KEY) => feed({ "rollout.signed": signFile("rollout", json, by) });

const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
afterEach(() => warned.mockClear());

describe("the downloaded update's check", () => {
  it("takes the file whose SHA-256 the signed rollout lists for the version the feed named, and reads only rollout.signed", async () => {
    const release = signed();
    expect(await checkDownload(FEED, VERSION, download(), [KEY.cert], release)).toEqual({ ok: true, sha256: sumOf(APP) });
    expect(release.asked).toEqual([`${FEED}/rollout.signed`]);
    expect(warned).not.toHaveBeenCalled();
  });

  it("takes a rollout signed by any certificate in the list, so a second one can be added before the key changes", async () => {
    expect(await checkDownload(FEED, VERSION, download(), [KEY.cert, NEXT.cert], signed(rollout(), NEXT))).toMatchObject({ ok: true });
    expect(await checkDownload(FEED, VERSION, download(), [KEY.cert, NEXT.cert], signed(rollout(), KEY))).toMatchObject({ ok: true });
    // And a program that holds only the first takes nothing signed by the second.
    expect(await checkDownload(FEED, VERSION, download(), [KEY.cert], signed(rollout(), NEXT))).toEqual({ ok: false, reason: NOT_SIGNED });
  });

  it("refuses a file that isn't the one listed: other bytes, one byte more, the app of another version", async () => {
    for (const bytes of ["another program", `${APP}\n`, "the AppImage of 0.9.840", ""]) {
      expect(await checkDownload(FEED, VERSION, download(bytes), [KEY.cert], signed())).toEqual({ ok: false, reason: NOT_SIGNED });
    }
    expect(warned).toHaveBeenCalledTimes(4);
    expect(warned).toHaveBeenLastCalledWith(expect.stringContaining(`update: ${VERSION} wasn't installed: its SHA-256 is ${sumOf("")}`));
    // A download that is gone by the time it is read.
    expect(await checkDownload(FEED, VERSION, join(dir, "gone.AppImage"), [KEY.cert], signed())).toEqual({ ok: false, reason: NOT_SIGNED });
  });

  it("refuses when the rollout isn't one fleetd signed: another key, a changed file, plain JSON, a signed release file, none", async () => {
    const right = signFile("rollout", rollout(), KEY);
    const changed = Uint8Array.from(right);
    changed[changed.length - 20] = (changed[changed.length - 20] ?? 0) ^ 1;
    // The listed sum swapped for the download's own, under the old signature.
    const swapped = Buffer.concat([right.subarray(0, right.indexOf(0x0a, right.indexOf(0x0a) + 1) + 1), Buffer.from(rollout(sumOf("another program")))]);
    const cases: [string, Record<string, Uint8Array | string>][] = [
      ["another key", { "rollout.signed": signFile("rollout", rollout(), OTHER) }],
      ["a changed file", { "rollout.signed": changed }],
      ["another sum under the old signature", { "rollout.signed": swapped }],
      ["plain JSON under the signed name", { "rollout.signed": rollout() }],
      ["a signed release file", { "rollout.signed": signFile("release", rollout(), KEY) }],
      ["an empty file", { "rollout.signed": "" }],
      ["only the plain file", { "rollout.json": rollout() }],
    ];
    for (const [name, held] of cases) {
      const release = feed(held);
      expect(await checkDownload(FEED, VERSION, download("another program"), [KEY.cert], release), name).toEqual({ ok: false, reason: NOT_SIGNED });
      expect(await checkDownload(FEED, VERSION, download(), [KEY.cert], release), name).toEqual({ ok: false, reason: NOT_SIGNED });
      // rollout.json is never read in its place.
      expect(release.asked, name).toEqual([`${FEED}/rollout.signed`, `${FEED}/rollout.signed`]);
    }
  });

  it("refuses a version the signed rollout doesn't list, or lists without a Linux app, and says it will look again", async () => {
    expect(await checkDownload(FEED, "0.9.846+20261225.ddddddd", download(), [KEY.cert], signed())).toEqual({ ok: false, reason: NOT_LISTED });
    // A build from before the rollout listed the app.
    expect(await checkDownload(FEED, "0.9.823+20261224.ccccccc", download(), [KEY.cert], signed())).toEqual({ ok: false, reason: NOT_LISTED });
    // A sum that isn't one, and a rollout with no builds.
    expect(await checkDownload(FEED, VERSION, download(), [KEY.cert], signed(rollout("not a sum")))).toEqual({ ok: false, reason: NOT_LISTED });
    expect(await checkDownload(FEED, VERSION, download(), [KEY.cert], signed("{}"))).toEqual({ ok: false, reason: NOT_LISTED });
    expect(await checkDownload(FEED, VERSION, download(), [KEY.cert], signed("null"))).toEqual({ ok: false, reason: NOT_LISTED });
  });

  it("refuses when the release doesn't answer: no network, a server's error", async () => {
    const offline = (() => Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch;
    expect(await checkDownload(FEED, VERSION, download(), [KEY.cert], offline)).toEqual({ ok: false, reason: NOT_REACHED });
    const down = (() => Promise.resolve(new Response("Bad Gateway", { status: 502 }))) as unknown as typeof fetch;
    expect(await checkDownload(FEED, VERSION, download(), [KEY.cert], down)).toEqual({ ok: false, reason: NOT_REACHED });
    expect(warned).toHaveBeenCalledTimes(2);
  });

  it("keeps nothing of a refusal: the same download is taken at the next check, once the signed rollout lists it", async () => {
    const path = download();
    const before = JSON.stringify({ serial: 6, builds: [{ build: "0.9.840", version: "0.9.840+20261224.bbbbbbb", appVersion: "0.9.840+20261224.bbbbbbb", appSha256: { [LINUX_APP]: sumOf("the AppImage of 0.9.840") } }] });
    expect(await checkDownload(FEED, VERSION, path, [KEY.cert], signed(before))).toEqual({ ok: false, reason: NOT_LISTED });
    expect(await checkDownload(FEED, VERSION, path, [KEY.cert], feed({}))).toEqual({ ok: false, reason: NOT_SIGNED });
    expect(await checkDownload(FEED, VERSION, path, [KEY.cert], signed())).toEqual({ ok: true, sha256: sumOf(APP) });
  });

  it("never says an update isn't installed in words the release's own update check reads as a failed updater", async () => {
    // .github/release/desktop-update-check.sh fails a package on a log line that starts `Error: ` or names ERR_UPDATER.
    await checkDownload(FEED, VERSION, download("another program"), [KEY.cert], signed());
    await checkDownload(FEED, VERSION, download(), [KEY.cert], feed({}));
    const lines = warned.mock.calls.map((call) => call.join(" "));
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toMatch(/^update: (?!.*ERR_UPDATER)/u);
  });

  it("lists every SHA-256 the rollout names for one app version, and reads a file's the same both ways", async () => {
    const two = JSON.stringify({
      builds: [
        { build: "0.9.845", appVersion: VERSION, appSha256: { [LINUX_APP]: sumOf("restapled") } },
        { build: "0.9.843", appVersion: VERSION, appSha256: { [LINUX_APP]: sumOf(APP), "fleetd-desktop-macos-universal.zip": sumOf("the Mac's") } },
      ],
    });
    expect(listedSums(signFile("rollout", two, KEY), VERSION, [KEY.cert])).toEqual(new Set([sumOf("restapled"), sumOf(APP)]));
    expect(() => listedSums(signFile("rollout", two, KEY), VERSION, [])).toThrow("rollout.signed isn't signed by fleetd's release key");
    const path = download("x".repeat((1 << 20) + 17));
    expect(await sha256(path)).toBe(sumOf("x".repeat((1 << 20) + 17)));
    expect(sha256Now(path)).toBe(sumOf("x".repeat((1 << 20) + 17)));
    expect(sha256Now(join(dir, "gone.AppImage"))).toBeNull();
  });
});

describe("the AppImage's install", () => {
  /** electron-updater's updater, as far as an install goes: the file it would install, and what it installed. */
  const updater = (file: string | null) => {
    const installed: [boolean | undefined, boolean | undefined][] = [];
    const u = {
      file,
      install(isSilent?: boolean, isForceRunAfter?: boolean): boolean {
        installed.push([isSilent, isForceRunAfter]);
        return true;
      },
      // As electron-updater's quitAndInstall and its quit handler call it.
      quitAndInstall: (): boolean => u.install(false, true),
      quit: (): boolean => u.install(true, false),
    };
    return { u, installed, gate: installOnlyChecked(u, () => u.file) };
  };

  it("installs the file that was checked, at a restart and at a quit alike", () => {
    const path = download();
    const { u, installed, gate } = updater(path);
    gate.allow(path, sumOf(APP));
    expect(u.quitAndInstall()).toBe(true);
    expect(u.quit()).toBe(true);
    expect(installed).toEqual([
      [false, true],
      [true, false],
    ]);
    expect(warned).not.toHaveBeenCalled();
  });

  it("installs nothing that wasn't checked: no check yet, no download, another file, the checked file changed since", () => {
    const path = download();
    const { u, installed, gate } = updater(path);
    // Downloaded, and its check hasn't ended (or refused it).
    expect(u.quit()).toBe(false);
    expect(u.quitAndInstall()).toBe(false);
    gate.allow(path, sumOf(APP));
    // A newer download took its place, unchecked so far.
    u.file = download("the next download");
    expect(u.quit()).toBe(false);
    u.file = null;
    expect(u.quit()).toBe(false);
    // The checked file, written over after its check.
    u.file = path;
    writeFileSync(path, "another program");
    expect(u.quitAndInstall()).toBe(false);
    expect(installed).toEqual([]);
    expect(warned).toHaveBeenCalledTimes(5);
    for (const call of warned.mock.calls) expect(call.join(" ")).toMatch(/^update: not installed: /u);
    // The bytes that were checked again: installed.
    writeFileSync(path, APP);
    expect(u.quitAndInstall()).toBe(true);
    expect(installed).toEqual([[false, true]]);
  });

  it("takes the newest check: a later download replaces the earlier one", () => {
    const first = download();
    const second = download("the next download");
    const { u, installed, gate } = updater(first);
    gate.allow(first, sumOf(APP));
    u.file = second;
    gate.allow(second, sumOf("the next download"));
    expect(u.quit()).toBe(true);
    u.file = first;
    expect(u.quit()).toBe(false);
    expect(installed).toEqual([[true, false]]);
  });
});
