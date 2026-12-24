// What fleetd's programs take from a release (`fleetd update`, the hub, a node, a machine's setup): only release.json
// and rollout.json out of release.signed and rollout.signed, signed by a listed key. Each rule on a stand-in release
// signed with a key made here; fleetd's own key is never in a test.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releases } from "../src/cli/setup/machine.ts";
import { run as nodeRun, type Place } from "../src/node/update/index.ts";
import { build, checkedTo, Failure, type Feed, HttpFeed, release, sha256Hex, signersOf, sums } from "../src/update/index.ts";
import { choose, type Picker, readRollout } from "../src/update/rollout.ts";
import { RELEASE_CERTS } from "../src/update/signed.ts";
import { tempHome } from "./helpers.ts";
import { signFile, testKey } from "./release_signing.ts";

const home = tempHome();
afterAll(() => home.done());

const KEY = testKey();
const OTHER = testKey();
const ASSET = "fleetd-linux-x64";
const bytesOf = (version: string) => new TextEncoder().encode(`fleetd ${version}`);
const pin = (version: string) => `${ASSET}-${sha256Hex(bytesOf(version)).slice(0, 16)}`;
const releaseJson = (version: string, more: object = {}) => JSON.stringify({ cliVersion: version, sha256: { [ASSET]: sha256Hex(bytesOf(version)) }, ...more });

/** A release as a directory of files: what it holds, and what was read from it, in order. */
function shelf(files: Record<string, Uint8Array | string>, signers: readonly string[] | undefined = [KEY.cert]): Feed & { reads: string[]; files: Record<string, Uint8Array | string> } {
  const reads: string[] = [];
  const get = async (name: string) => {
    reads.push(name);
    const file = files[name];
    if (file === undefined) throw new Error(`GET \`https://releases.test/edge/${name}\`: 404 Not Found`);
    return typeof file === "string" ? new TextEncoder().encode(file) : file;
  };
  return { reads, files, get, stream: async (name, sink) => sink(await get(name)), ...(signers ? { signers } : {}) };
}

let dirs = 0;
/** Who picks: everyone's ring, with a place of its own for the rollout's serial. */
const who = (): Picker & { serialAt: string } => ({ ring: "everyone", bucket: 0, speed: "fast", serialAt: join(home.dir, `who-${dirs++}`, "rollout-serial") });
const NOW = Date.parse("2026-12-24T12:00:00Z");
const said = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(Failure);
    return (e as Error).message;
  }
  return "taken";
};

type Listed = { build: string; version: string; pulledAt?: string };
const rolloutJson = (serial: number | undefined, builds: Listed[]) =>
  JSON.stringify({
    builds: builds.map((b) => ({
      build: b.build,
      version: b.version,
      commit: "0".repeat(40),
      publishedAt: "2026-12-20T10:00:00Z",
      passedAt: "2026-12-20T11:00:00Z",
      sha256: { [ASSET]: sha256Hex(bytesOf(b.version)) },
      ...(b.pulledAt ? { pulledAt: b.pulledAt } : {}),
    })),
    ...(serial !== undefined ? { serial } : {}),
  });
/** Each numbered build's own release: its pinned file, and nothing signed. */
const buildShelves = () => {
  const made = new Map<string, ReturnType<typeof shelf>>();
  return {
    made,
    of: (n: string): Feed => {
      const version = `${n}+20261224.abcdef0`;
      const s = made.get(n) ?? shelf({ [pin(version)]: bytesOf(version) }, undefined);
      made.set(n, s);
      return s;
    },
  };
};
const v = (n: string) => `${n}+20261224.abcdef0`;

test("a release fleetd signed installs: the build its release.signed names, checked against the checksum there", async () => {
  // The plain files beside it name another build: nothing reads them.
  const feed = shelf({
    "release.signed": signFile("release", releaseJson("1.1.0"), KEY.key),
    "release.json": releaseJson("9.9.9"),
    SHA256SUMS: `${sha256Hex(bytesOf("9.9.9"))}  ${ASSET}\n`,
    [ASSET]: bytesOf("9.9.9"),
    [pin("1.1.0")]: bytesOf("1.1.0"),
  });
  const c = await choose(feed, who(), "1.0.0", NOW);
  expect(c.kind === "move" && c.to).toBe("1.1.0");
  if (c.kind !== "move") return;
  const to = join(home.dir, "installed");
  await checkedTo(c.feed, await c.sums(), ASSET, to);
  expect(readFileSync(to, "utf8")).toBe("fleetd 1.1.0");
  expect(feed.reads).toEqual(["rollout.signed", "release.signed", pin("1.1.0")]);
  // The other readers of a release take the same file: a node and a machine's setup (build, sums).
  expect((await build(feed)).cliVersion).toBe("1.1.0");
  expect((await sums(feed)).get(ASSET)).toBe(sha256Hex(bytesOf("1.1.0")));
});

test("a release.signed that a listed key didn't sign as it is installs nothing, and no plain file is read in its place", async () => {
  const good = signFile("release", releaseJson("1.1.0"), KEY.key);
  const at = (index: number) => {
    const changed = Uint8Array.from(good);
    changed[index] = changed[index]! ^ 1;
    return changed;
  };
  // Another letter of base64 in the signature's place: a changed bit can leave base64's letters.
  const letter = (index: number) => {
    const changed = Uint8Array.from(good);
    changed[index] = changed[index] === 0x41 ? 0x42 : 0x41;
    return changed;
  };
  const notOurs = "the release's release.signed isn't signed by fleetd's release key: nothing was installed";
  const notSigned = "the release's release.signed isn't a signed release file (its first line isn't `fleetd release v1`): nothing was installed";
  const cases: [string, Uint8Array | string, string][] = [
    ["one byte of the JSON changed", at(good.length - 3), notOurs],
    ["one letter of the signature changed", letter(30), notOurs],
    ["signed by another key", signFile("release", releaseJson("1.1.0"), OTHER.key), notOurs],
    ["a rollout's signature", signFile("rollout", releaseJson("1.1.0"), KEY.key), notSigned],
    ["release.json itself under the name", releaseJson("1.1.0"), notSigned],
    ["cut short", good.subarray(0, good.length - 20), notOurs],
    ["no signature on its line", `fleetd release v1\n\n${releaseJson("1.1.0")}`, "the release's release.signed's signature line isn't base64: nothing was installed"],
    ["empty", "", notSigned],
  ];
  for (const [what, file, why] of cases) {
    const feed = shelf({ "release.signed": file, "release.json": releaseJson("1.1.0"), SHA256SUMS: `${sha256Hex(bytesOf("1.1.0"))}  ${ASSET}\n`, [ASSET]: bytesOf("1.1.0"), [pin("1.1.0")]: bytesOf("1.1.0") });
    expect([what, await said(choose(feed, who(), "1.0.0", NOW))]).toEqual([what, why]);
    expect([what, await said(build(feed))]).toEqual([what, why]);
    expect([what, await said(sums(feed))]).toEqual([what, why]);
    expect([what, feed.reads.filter((name) => !name.endsWith(".signed"))]).toEqual([what, []]);
  }
});

test("a download that isn't the build the signed files name is refused: nothing is put in place, on a machine and on a node", async () => {
  const other = new TextEncoder().encode("not fleetd's build");
  const mismatch = (version: string) => `\`${ASSET}\`: checksum mismatch (expected \`${sha256Hex(bytesOf(version))}\`, got \`${sha256Hex(other)}\`); nothing was changed`;
  // `fleetd update` and a workspace: the release is signed, and the file under the build's own name holds other bytes.
  const feed = shelf({ "release.signed": signFile("release", releaseJson("1.1.0"), KEY.key), [pin("1.1.0")]: other });
  const c = await choose(feed, who(), "1.0.0", NOW);
  expect(c.kind).toBe("move");
  if (c.kind !== "move") return;
  const to = join(home.dir, "wrong-bytes", "fleetd");
  mkdirSync(join(home.dir, "wrong-bytes"));
  writeFileSync(to, "old build");
  expect(await said(checkedTo(c.feed, await c.sums(), ASSET, to))).toBe(mismatch("1.1.0"));
  expect(readFileSync(to, "utf8")).toBe("old build");
  expect(readdirSync(join(home.dir, "wrong-bytes"))).toEqual(["fleetd"]);
  expect(feed.reads).toEqual(["rollout.signed", "release.signed", pin("1.1.0")]);
  // The same for a build the signed rollout picks, from that build's own release.
  const wrong = shelf({ [pin(v("0.9.21"))]: other }, undefined);
  const rolled = shelf({ "rollout.signed": signFile("rollout", rolloutJson(1000, [{ build: "0.9.21", version: v("0.9.21") }, { build: "0.9.20", version: v("0.9.20") }]), KEY.key) });
  const r = await choose(rolled, who(), v("0.9.20"), NOW, () => wrong);
  expect(r.kind).toBe("move");
  if (r.kind !== "move") return;
  expect(await said(checkedTo(r.feed, await r.sums(), ASSET, to))).toBe(mismatch(v("0.9.21")));
  expect(readFileSync(to, "utf8")).toBe("old build");
  // A node: asked onto the release's build, and sent a build by its number.
  const dir = join(home.dir, "node-wrong-bytes");
  mkdirSync(join(dir, "bin"), { recursive: true });
  const exe = join(dir, "bin", "fleetd");
  writeFileSync(exe, "old build");
  const started: unknown[] = [];
  const node = (running: string, update: Parameters<typeof nodeRun>[0], from: Feed) => {
    const p: Place = { home: join(dir, "node"), exe, services: [{ name: "fleetd-node", unit: "node" }], running, releaseBuild: true, flavour: "bun", asset: ASSET };
    return said(nodeRun(update, p.home, { place: p, feed: from, previous: () => new TextEncoder().encode("old build"), startWatcher: (plan) => started.push(plan) }));
  };
  expect(await node("1.0.0", { version: "1.1.0", channel: "edge" }, shelf({ "release.signed": signFile("release", releaseJson("1.1.0"), KEY.key), [pin("1.1.0")]: other }))).toBe(mismatch("1.1.0"));
  const sent = { version: v("0.9.21"), channel: "edge", build: "0.9.21", sha256: { [ASSET]: sha256Hex(bytesOf(v("0.9.21"))) } };
  expect(await node(v("0.9.20"), sent, shelf({ "rollout.signed": rolled.files["rollout.signed"]!, [pin(v("0.9.21"))]: other }))).toBe(mismatch(v("0.9.21")));
  expect(readFileSync(exe, "utf8")).toBe("old build");
  expect(readdirSync(join(dir, "bin"))).toEqual(["fleetd"]);
  expect(started).toEqual([]);
});

test("a release with no release.signed installs nothing, whatever its release.json and SHA256SUMS say", async () => {
  const feed = shelf({ "release.json": releaseJson("1.1.0"), SHA256SUMS: `${sha256Hex(bytesOf("1.1.0"))}  ${ASSET}\n`, [ASSET]: bytesOf("1.1.0"), [pin("1.1.0")]: bytesOf("1.1.0") });
  const why = "the release has no release.signed, the file fleetd signs a release with: nothing was installed";
  expect(await said(choose(feed, who(), "1.0.0", NOW))).toBe(why);
  expect(await said(build(feed))).toBe(why);
  expect(await said(sums(feed))).toBe(why);
  expect(feed.reads.filter((name) => !name.endsWith(".signed"))).toEqual([]);
  // A signed release that lists no checksum for its build: its SHA256SUMS doesn't stand in.
  const bare = shelf({ "release.signed": signFile("release", JSON.stringify({ cliVersion: "1.1.0" }), KEY.key), SHA256SUMS: `${sha256Hex(bytesOf("1.1.0"))}  ${ASSET}\n`, [ASSET]: bytesOf("1.1.0") });
  expect(await said(build(bare))).toBe("the release's release.signed lists no checksums: nothing was installed");
  const c = await choose(bare, who(), "1.0.0", NOW);
  expect(c.kind === "move" ? await said(c.sums()) : c.kind).toBe("the release's release.signed lists no checksums: nothing was installed");
  expect(bare.reads).not.toContain("SHA256SUMS");
});

test("a signed release that names the running build or an older one changes nothing", async () => {
  for (const running of ["1.1.0", "1.2.0", "2.0.0"]) {
    const feed = shelf({ "release.signed": signFile("release", releaseJson("1.1.0"), KEY.key), [pin("1.1.0")]: bytesOf("1.1.0") });
    expect(await choose(feed, who(), running, NOW)).toEqual({ kind: "stay", why: "it runs the newest build", newest: "1.1.0" });
  }
});

test("the rollout is read out of rollout.signed: its pick, with that build's checksums from the same file", async () => {
  const shelves = buildShelves();
  const signed = rolloutJson(1000, [{ build: "0.9.21", version: v("0.9.21") }, { build: "0.9.20", version: v("0.9.20") }]);
  // The plain rollout.json beside it lists a build the signed one doesn't: nothing reads it.
  const feed = shelf({ "rollout.signed": signFile("rollout", signed, KEY.key), "rollout.json": rolloutJson(2000, [{ build: "0.9.99", version: v("0.9.99") }]) });
  const c = await choose(feed, who(), v("0.9.20"), NOW, shelves.of);
  expect(c.kind === "move" && [c.to, c.back]).toEqual([v("0.9.21"), false]);
  if (c.kind !== "move") return;
  const to = join(home.dir, "rolled");
  await checkedTo(c.feed, await c.sums(), ASSET, to);
  expect(readFileSync(to, "utf8")).toBe(`fleetd ${v("0.9.21")}`);
  expect(feed.reads).toEqual(["rollout.signed"]);
  expect(shelves.made.get("0.9.21")!.reads).toEqual([pin(v("0.9.21"))]);
});

test("a rollout.signed that a listed key didn't sign stops the update: the release's newest build isn't taken in its place", async () => {
  const rollout = rolloutJson(1000, [{ build: "0.9.21", version: v("0.9.21") }]);
  const notOurs = "the release's rollout.signed isn't signed by fleetd's release key: nothing was installed";
  const cases: [Uint8Array | string, string][] = [
    [signFile("rollout", rollout, OTHER.key), notOurs],
    [signFile("release", rollout, KEY.key), "the release's rollout.signed isn't a signed rollout file (its first line isn't `fleetd rollout v1`): nothing was installed"],
    [rollout, "the release's rollout.signed isn't a signed rollout file (its first line isn't `fleetd rollout v1`): nothing was installed"],
  ];
  for (const [file, why] of cases) {
    const feed = shelf({ "rollout.signed": file, "rollout.json": rollout, "release.signed": signFile("release", releaseJson(v("0.9.21")), KEY.key) });
    expect(await said(choose(feed, who(), v("0.9.20"), NOW))).toBe(why);
    expect(feed.reads).toEqual(["rollout.signed"]);
  }
});

test("an older rollout than one the machine has read changes nothing; the same one and a newer one are taken", async () => {
  const shelves = buildShelves();
  const me = who();
  const halted = signFile("rollout", rolloutJson(2000, [{ build: "0.9.21", version: v("0.9.21"), pulledAt: "2026-12-24T11:00:00Z" }, { build: "0.9.20", version: v("0.9.20") }]), KEY.key);
  const before = signFile("rollout", rolloutJson(1000, [{ build: "0.9.21", version: v("0.9.21") }, { build: "0.9.20", version: v("0.9.20") }]), KEY.key);
  const feed = shelf({ "rollout.signed": halted });
  // 0.9.21 was pulled: a machine on 0.9.20 stays, and remembers that rollout.
  expect((await choose(feed, me, v("0.9.20"), NOW, shelves.of)).kind).toBe("stay");
  expect(readFileSync(me.serialAt, "utf8")).toBe("2000\n");
  // The rollout from before the pull, correctly signed, served again: 0.9.21 is not installed.
  feed.files["rollout.signed"] = before;
  const older = "the release's rollout.signed is an older one than this machine has read: nothing was changed, try again in a few minutes (a workspace reads it again by itself)";
  expect(await said(choose(feed, me, v("0.9.20"), NOW, shelves.of))).toBe(older);
  expect(await said(readRollout(feed, me.serialAt))).toBe(older);
  // One with no serial at all is older than any.
  feed.files["rollout.signed"] = signFile("rollout", rolloutJson(undefined, [{ build: "0.9.21", version: v("0.9.21") }]), KEY.key);
  expect(await said(choose(feed, me, v("0.9.20"), NOW, shelves.of))).toBe(older);
  expect(readFileSync(me.serialAt, "utf8")).toBe("2000\n");
  // The same one again, and the next: taken.
  feed.files["rollout.signed"] = halted;
  expect((await choose(feed, me, v("0.9.20"), NOW, shelves.of)).kind).toBe("stay");
  feed.files["rollout.signed"] = signFile("rollout", rolloutJson(3000, [{ build: "0.9.22", version: v("0.9.22") }, { build: "0.9.21", version: v("0.9.21"), pulledAt: "2026-12-24T11:00:00Z" }]), KEY.key);
  const c = await choose(feed, me, v("0.9.20"), NOW, shelves.of);
  expect(c.kind === "move" && c.to).toBe(v("0.9.22"));
  expect(readFileSync(me.serialAt, "utf8")).toBe("3000\n");
  // A machine that read none yet takes the older one: it has nothing to compare it with.
  feed.files["rollout.signed"] = before;
  const fresh = await choose(feed, who(), v("0.9.20"), NOW, shelves.of);
  expect(fresh.kind === "move" && fresh.to).toBe(v("0.9.21"));
  // A serial file that doesn't read as a number counts as none, so a damaged one never holds a machine back.
  for (const damaged of ["", "soon\n", "-5\n", "1e999\n", "12.5\n"]) {
    writeFileSync(me.serialAt, damaged);
    expect([damaged, (await choose(feed, me, v("0.9.20"), NOW, shelves.of)).kind]).toEqual([damaged, "move"]);
    expect(readFileSync(me.serialAt, "utf8")).toBe("1000\n");
  }
});

test("a release that had a rollout and has none now changes nothing; one that never had one follows its newest build", async () => {
  const shelves = buildShelves();
  const me = who();
  const release = signFile("release", releaseJson(v("0.9.22")), KEY.key);
  const feed = shelf({ "release.signed": release, "rollout.signed": signFile("rollout", rolloutJson(1000, [{ build: "0.9.20", version: v("0.9.20") }]), KEY.key) });
  expect((await choose(feed, me, v("0.9.20"), NOW, shelves.of)).kind).toBe("stay");
  // Its rollout.signed is away (a file is, for a moment, while it is replaced): 0.9.22 isn't taken past the rollout.
  delete feed.files["rollout.signed"];
  feed.files["rollout.json"] = rolloutJson(5000, [{ build: "0.9.22", version: v("0.9.22") }]);
  expect(await said(choose(feed, me, v("0.9.20"), NOW, shelves.of))).toBe("the release has no rollout.signed right now, and had one before: nothing was changed, try again in a few minutes (a workspace reads it again by itself)");
  expect(feed.reads).not.toContain("rollout.json");
  // A machine that never read a rollout (a release without one): the signed release's newest build.
  const c = await choose(feed, who(), v("0.9.20"), NOW, shelves.of);
  expect(c.kind === "move" && c.to).toBe(v("0.9.22"));
  // Back again: read as before.
  feed.files["rollout.signed"] = signFile("rollout", rolloutJson(1000, [{ build: "0.9.20", version: v("0.9.20") }]), KEY.key);
  expect((await choose(feed, me, v("0.9.20"), NOW, shelves.of)).kind).toBe("stay");
});

test("a file that can't be read is not one that isn't there: no network, a failing server", async () => {
  for (const [error, why] of [
    ["this machine can't reach releases.test (no route to it): check its connection, then try again", "this machine can't reach releases.test (no route to it): check its connection, then try again"],
    ["GET `https://releases.test/edge/rollout.signed`: 503 Service Unavailable", "couldn't read the release's rollout.signed: GET `https://releases.test/edge/rollout.signed`: 503 Service Unavailable"],
  ] as const) {
    const feed: Feed = { signers: [KEY.cert], get: async () => Promise.reject(new Error(error)) };
    const me = who();
    expect(await said(choose(feed, me, "1.0.0", NOW))).toBe(why);
    expect(existsSync(me.serialAt)).toBe(false);
  }
  // The release file the same way, where there is no rollout.
  const feed: Feed = {
    signers: [KEY.cert],
    get: async (name) => Promise.reject(new Error(name === "rollout.signed" ? "GET `https://releases.test/edge/rollout.signed`: 404 Not Found" : "GET `https://releases.test/edge/release.signed`: 503 Service Unavailable")),
  };
  expect(await said(choose(feed, who(), "1.0.0", NOW))).toBe("couldn't read the release: GET `https://releases.test/edge/release.signed`: 503 Service Unavailable");
});

test("with a second certificate listed, either key's files are taken; a list of one takes only its own", async () => {
  const first = shelf({ "release.signed": signFile("release", releaseJson("1.1.0"), KEY.key) }, [KEY.cert, OTHER.cert]);
  const second = shelf({ "release.signed": signFile("release", releaseJson("1.1.0"), OTHER.key) }, [KEY.cert, OTHER.cert]);
  expect([(await release(first)).cliVersion, (await release(second)).cliVersion]).toEqual(["1.1.0", "1.1.0"]);
  // A build from before the second certificate was listed doesn't take the new key's files: so it is listed one build
  // before it signs.
  const early = shelf({ "release.signed": signFile("release", releaseJson("1.1.0"), OTHER.key) }, [KEY.cert]);
  expect(await said(release(early))).toBe("the release's release.signed isn't signed by fleetd's release key: nothing was installed");
  const rollout = signFile("rollout", rolloutJson(1000, [{ build: "0.9.21", version: v("0.9.21") }]), OTHER.key);
  expect((await readRollout(shelf({ "rollout.signed": rollout }, [KEY.cert, OTHER.cert])))?.builds[0]?.build).toBe("0.9.21");
});

test("a program built with no certificate (a fork that signs nothing) reads the plain files, as before", async () => {
  const feed = shelf({ "release.json": JSON.stringify({ cliVersion: "1.1.0" }), SHA256SUMS: `${sha256Hex(bytesOf("1.1.0"))}  ${ASSET}\n`, [ASSET]: bytesOf("1.1.0") }, []);
  const c = await choose(feed, who(), "1.0.0", NOW);
  expect(c.kind === "move" && c.to).toBe("1.1.0");
  if (c.kind !== "move") return;
  const to = join(home.dir, "fork");
  await checkedTo(c.feed, await c.sums(), ASSET, to);
  expect(readFileSync(to, "utf8")).toBe("fleetd 1.1.0");
  expect(feed.reads).toEqual(["rollout.json", "release.json", "SHA256SUMS", ASSET]);
  const rolled = shelf({ "rollout.json": rolloutJson(undefined, [{ build: "0.9.21", version: v("0.9.21") }]) }, []);
  expect((await readRollout(rolled, who().serialAt))?.builds[0]?.build).toBe("0.9.21");
});

test("fleetd's own list is in the program, and the real feed takes no other: not from its address, not from the environment", async () => {
  expect(RELEASE_CERTS.length).toBeGreaterThan(0);
  const files: Record<string, Uint8Array | string> = {
    "release.signed": signFile("release", releaseJson("1.1.0"), KEY.key),
    "rollout.signed": signFile("rollout", rolloutJson(1000, [{ build: "0.9.21", version: v("0.9.21") }]), KEY.key),
    "release.json": releaseJson("1.1.0"),
    SHA256SUMS: `${sha256Hex(bytesOf("1.1.0"))}  ${ASSET}\n`,
    [ASSET]: bytesOf("1.1.0"),
    [pin("1.1.0")]: bytesOf("1.1.0"),
  };
  const asked: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      const name = new URL(request.url).pathname.slice(1);
      asked.push(name);
      const file = files[name];
      return file ? new Response(file) : new Response("Not Found", { status: 404 });
    },
  });
  const list = join(home.dir, "certs.pem");
  writeFileSync(list, KEY.cert);
  const was = { RELEASE_CERTS: process.env.RELEASE_CERTS, FLEETD_RELEASE_CERTS: process.env.FLEETD_RELEASE_CERTS, FLEETD_BASE_URL: process.env.FLEETD_BASE_URL };
  process.env.RELEASE_CERTS = list;
  process.env.FLEETD_RELEASE_CERTS = list;
  process.env.FLEETD_BASE_URL = `http://127.0.0.1:${server.port}`;
  // `fleetd machine add`, fetching this version's build for a machine of another kind (its release, at that address).
  const forMachine = async (): Promise<string> => {
    try {
      await releases.build("1.1.0", ASSET);
    } catch (e) {
      return (e as Error).message;
    }
    return "taken";
  };
  try {
    const feed = new HttpFeed(`http://127.0.0.1:${server.port}`);
    expect((feed as Feed).signers).toBeUndefined();
    expect(signersOf(feed)).toBe(RELEASE_CERTS);
    // A release another key signed, at another address: refused.
    const notOurs = "isn't signed by fleetd's release key: nothing was installed";
    expect(await said(release(feed))).toBe(`the release's release.signed ${notOurs}`);
    expect(await said(choose(feed, who(), "1.0.0", NOW))).toBe(`the release's rollout.signed ${notOurs}`);
    expect(await forMachine()).toContain(`the release's release.signed ${notOurs}`);
    // And one with no signed file at all.
    delete files["release.signed"];
    delete files["rollout.signed"];
    expect(await said(choose(feed, who(), "1.0.0", NOW))).toBe("the release has no release.signed, the file fleetd signs a release with: nothing was installed");
    expect(await forMachine()).toContain("the release has no release.signed, the file fleetd signs a release with: nothing was installed");
    // The plain files beside them were never asked for.
    expect([...new Set(asked)].sort()).toEqual(["release.signed", "rollout.signed"]);
  } finally {
    for (const [name, value] of Object.entries(was)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await server.stop(true);
  }
});

test("a node asked onto a build of a release that isn't signed keeps the build it runs", async () => {
  const dir = join(home.dir, "node");
  mkdirSync(join(dir, "bin"), { recursive: true });
  const exe = join(dir, "bin", "fleetd");
  writeFileSync(exe, "old build");
  const p: Place = { home: join(dir, "node"), exe, services: [{ name: "fleetd-node", unit: "node" }], running: "1.0.0", releaseBuild: true, flavour: "bun", asset: ASSET };
  const started: unknown[] = [];
  for (const files of [
    { "release.json": releaseJson("1.1.0"), SHA256SUMS: `${sha256Hex(bytesOf("1.1.0"))}  ${ASSET}\n`, [ASSET]: bytesOf("1.1.0"), [pin("1.1.0")]: bytesOf("1.1.0") },
    { "release.signed": signFile("release", releaseJson("1.1.0"), OTHER.key), [pin("1.1.0")]: bytesOf("1.1.0") },
  ]) {
    const feed = shelf(files);
    const why = await said(nodeRun({ version: "1.1.0", channel: "edge" }, p.home, { place: p, feed, previous: () => new TextEncoder().encode("old build"), startWatcher: (plan) => started.push(plan) }));
    expect(why).toEndWith(": nothing was installed");
    expect(feed.reads).toEqual(["release.signed"]);
    expect(readFileSync(exe, "utf8")).toBe("old build");
  }
  expect(started).toEqual([]);
});

test("a node sent a build with its checksums takes the checksums the signed rollout lists for that build, never the ones it was sent", async () => {
  const dir = join(home.dir, "node-named");
  mkdirSync(join(dir, "bin"), { recursive: true });
  const exe = join(dir, "bin", "fleetd");
  const p: Place = { home: join(dir, "node"), exe, services: [{ name: "fleetd-node", unit: "node" }], running: v("0.9.20"), releaseBuild: true, flavour: "bun", asset: ASSET };
  const started: unknown[] = [];
  const to = v("0.9.21");
  const sent = (bytes: Uint8Array) => ({ version: to, channel: "edge", build: "0.9.21", sha256: { [ASSET]: sha256Hex(bytes) } });
  const run = (update: ReturnType<typeof sent>, feed: Feed) => {
    writeFileSync(exe, "old build");
    return said(nodeRun(update, p.home, { place: p, feed, previous: () => new TextEncoder().encode("old build"), startWatcher: (plan) => started.push(plan) }));
  };
  // Another file than fleetd's build, under the name its own checksum gives it, with that checksum sent.
  const other = new TextEncoder().encode("not fleetd's build");
  const otherName = `${ASSET}-${sha256Hex(other).slice(0, 16)}`;
  const listing = rolloutJson(1000, [{ build: "0.9.21", version: to }, { build: "0.9.20", version: v("0.9.20") }]);
  const refusals: [string, Record<string, Uint8Array | string>, string][] = [
    ["no signed rollout", { "rollout.json": listing }, "the release's rollout.signed doesn't list 0.9.21 · Dec 24, the build the workspace named: nothing was installed"],
    ["another key's", { "rollout.signed": signFile("rollout", listing, OTHER.key) }, "the release's rollout.signed isn't signed by fleetd's release key: nothing was installed"],
    [
      "the build not listed",
      { "rollout.signed": signFile("rollout", rolloutJson(1000, [{ build: "0.9.20", version: v("0.9.20") }]), KEY.key) },
      "the release's rollout.signed doesn't list 0.9.21 · Dec 24, the build the workspace named: nothing was installed",
    ],
    [
      "the number listed for another version",
      { "rollout.signed": signFile("rollout", rolloutJson(1000, [{ build: "0.9.21", version: v("0.9.22") }]), KEY.key) },
      "the release's rollout.signed doesn't list 0.9.21 · Dec 24, the build the workspace named: nothing was installed",
    ],
  ];
  for (const [what, files, why] of refusals) {
    const feed = shelf({ ...files, [otherName]: other, [pin(to)]: bytesOf(to) });
    expect([what, await run(sent(other), feed)]).toEqual([what, why]);
    expect([what, feed.reads]).toEqual([what, ["rollout.signed"]]);
    expect(readFileSync(exe, "utf8")).toBe("old build");
  }
  expect(started).toEqual([]);
  // Listed: fleetd's build is installed, by the checksum in the signed rollout, whichever was sent.
  for (const update of [sent(other), sent(bytesOf(to))]) {
    const feed = shelf({ "rollout.signed": signFile("rollout", listing, KEY.key), [otherName]: other, [pin(to)]: bytesOf(to) });
    expect(await run(update, feed)).toBe("taken");
    expect(feed.reads).toEqual(["rollout.signed", pin(to)]);
    expect(readFileSync(exe, "utf8")).toBe(`fleetd ${to}`);
  }
  expect(started).toHaveLength(2);
  // A program that lists no signer (a fork that signs nothing) takes what its workspace sent, as before.
  const fork = shelf({ [pin(to)]: bytesOf(to) }, []);
  expect(await run(sent(bytesOf(to)), fork)).toBe("taken");
  expect(fork.reads).toEqual([pin(to)]);
});
