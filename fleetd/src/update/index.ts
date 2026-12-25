// fleetd updating itself, shared by `fleetd update`, the hub's `hub_update` and a
// node its hub asks to: the release channel, the channel's files and a download checked against its signed checksums, the
// swap that keeps the binary it replaces, the services `fleetd init` made (service.ts), and the watcher that restarts
// one and puts the previous build back if it doesn't come up (finish.ts).
//
// Release assets have version-less names next to `SHA256SUMS` and `release.json`, at `releases/download/edge/` or
// `releases/latest/download/`. When one answers a server error or doesn't answer, the same asset comes through the
// releases API instead, checked the same way. `FLEETD_BASE_URL` points at another asset directory.
//
// Edge republishes those names in place after every merge, and GitHub's downloads can serve one build's release.json, an
// older SHA256SUMS from a cache and the next build's binary to the same reader (a hub on Nov 9 failed its update so). So
// an update reads one file, release.json, for both the build and its checksums (`sha256`), and downloads each CLI build
// under its pinned name, `<asset>-<first 16 hex digits of its SHA-256>`, which never changes once uploaded
// (publish.sh).
//
// That file is read out of release.signed, which holds its bytes under a signature of fleetd's updates key
// (signed.ts): a release without one, or with one no listed certificate signed, installs nothing, and the same goes
// for the rollout (rollout.ts, rollout.signed). `FLEETD_BASE_URL` moves the place, never who signs. Only a program
// built with an empty release-certs.pem (a fork that signs nothing) reads the plain release.json, and for a release
// without pins its SHA256SUMS and plain names.
//
// The Rust build downloads a release's packed `<asset>.lzma` when its SHA256SUMS lists one; Bun has no LZMA decoder,
// so this port always takes the plain asset, which every release has beside it, checked against the same line.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync, chmodSync, copyFileSync, realpathSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { UpdateStage } from "../shared/contracts.ts";
import { VERSION } from "../shared/version.ts";
import { RELEASE_CERTS, type SignedKind, signedName, verifySigned } from "./signed.ts";
import { edgeStamp } from "./version.ts";

export const REPO = "unlaboredlabs/fleetd";

export type Channel = "edge" | "stable";

export function parseChannel(name: string): Channel {
  if (name === "edge" || name === "nightly") return "edge";
  if (name === "stable" || name === "latest") return "stable";
  throw new Error(`unknown channel ${JSON.stringify(name)}: use edge or stable`);
}

/** Edge builds stay on edge and tagged builds on stable; until the first tag, local builds follow edge. */
export const channelOf = (version: string, releaseBuild: boolean): Channel => (edgeStamp(version) || !releaseBuild ? "edge" : "stable");

/**
 * Where the release's assets are: `FLEETD_BASE_URL`, else the edge release's download directory, whatever the channel.
 * Builds are 0.MINOR.PATCH releases now (release.version-scheme), which `channelOf` reads as stable, and every one of
 * them is published there; no tagged stable release exists.
 */
export const baseUrl = (_c?: Channel) => process.env.FLEETD_BASE_URL ?? `https://github.com/${REPO}/releases/download/edge`;

/** Why an update didn't happen, at which stage, in one plain sentence. */
export class Failure extends Error {
  constructor(
    readonly stage: UpdateStage,
    message: string,
  ) {
    super(message);
    this.name = "Failure";
  }
}

/** A channel's asset directory; tests stand in a fake release feed. */
export interface Feed {
  /** The asset's bytes, or a thrown Error in plain words: for the small files. */
  get(name: string): Promise<Uint8Array>;
  /** The asset's chunks to `sink` as they arrive. */
  stream?(name: string, sink: (chunk: Uint8Array) => void | Promise<void>): Promise<void>;
  /** Who signs this feed's files, in place of fleetd's own list: a test's stand-in release names its test key here.
   * A real feed (HttpFeed) never names its own, and nothing outside the program (a variable, a file) sets it. */
  readonly signers?: readonly string[];
}

/** The certificates and public keys whose signature `feed`'s release files need; none for a program built without
 * any. */
export const signersOf = (feed: Feed): readonly string[] => feed.signers ?? RELEASE_CERTS;

/** A feed's answer that the file isn't in the release. */
export const notThere = (e: unknown): boolean => /: 404\b/.test(e instanceof Error ? e.message : String(e));

/**
 * The release's JSON of `kind` (release.json, rollout.json): out of its signed file, once one of the feed's signers
 * signed it; the plain file for a program built with no certificate. Throws the feed's own error when the file can't
 * be read (`notThere` for one the release doesn't hold), and a Failure for one that isn't signed by them.
 */
export async function signedJson(feed: Feed, kind: SignedKind): Promise<Uint8Array> {
  const certs = signersOf(feed);
  if (certs.length === 0) return feed.get(`${kind}.json`);
  const file = await feed.get(signedName(kind));
  try {
    return verifySigned(kind, file, certs);
  } catch (e) {
    throw new Failure("download", `the release's ${(e as Error).message}: nothing was installed`);
  }
}

export const GITHUB_FAILING = "GitHub's downloads are failing right now, try again later";
/** What a failure says when no answer came at all, from the release nor its API: this machine's network, not GitHub's. */
export const UNREACHED = "this machine can't reach";

const STALL_MS = 60_000;
/** A small file's whole wait (rollout.json, release.json): ten minutes of silence each, twice, read as a hang. */
export const SMALL_WAIT_MS = 30_000;
const RESUMES = 5;
const RESUME_WAIT_MS = 1000;

class Again extends Error {}
class Final extends Error {}
/** No answer at all (no DNS, no connection, a timeout): an Again, with `short` saying why in a few words. */
class Unreached extends Again {
  constructor(
    message: string,
    readonly short: string,
  ) {
    super(message);
  }
}

/** A fetch that got no answer, in a few plain words; undefined for anything else. */
export function noAnswer(e: unknown): string | undefined {
  const err = e as { name?: string; code?: unknown; message?: string };
  if (err?.name === "TimeoutError") return `no answer in ${SMALL_WAIT_MS / 1000} s`;
  if (err?.code === "ECONNREFUSED" || err?.code === "ConnectionRefused") return "connection refused";
  if (err?.code === "ENOTFOUND" || err?.code === "EAI_AGAIN") return "its name doesn't resolve";
  if (err?.code === "ECONNRESET" || err?.code === "ETIMEDOUT" || err?.code === "ENETUNREACH" || err?.code === "EHOSTUNREACH") return "no route to it";
  return undefined;
}

/** GitHub's API for the release whose download directory is `base`. */
export function releaseApi(base: string): string | undefined {
  const rest = base.startsWith("https://github.com/") ? base.slice(19) : undefined;
  const at = rest?.indexOf("/releases/") ?? -1;
  if (rest === undefined || at < 0) return undefined;
  const repo = rest.slice(0, at);
  const release = rest.slice(at + 10).replace(/\/+$/, "");
  if (release === "latest/download") return `https://api.github.com/repos/${repo}/releases/latest`;
  if (!release.startsWith("download/")) return undefined;
  return `https://api.github.com/repos/${repo}/releases/tags/${release.slice(9)}`;
}

const bothFailed = (link: string, api: string) => `${GITHUB_FAILING} (${link}; through GitHub's API: ${api})`;
const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};
const unreached = (url: string, cause: string) => `${UNREACHED} ${hostOf(url)} (${cause}): check its connection, then try again`;
const after = (link: string | undefined, e: string) => (link !== undefined ? bothFailed(link, e) : e);
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The real feed: plain GETs under `base`, and for a GitHub release, its `api` when those fail. */
export class HttpFeed implements Feed {
  constructor(
    readonly base: string,
    readonly api: string | undefined = releaseApi(base),
  ) {}

  private async apiUrl(name: string): Promise<string> {
    const api = this.api!;
    let answer: Response;
    try {
      answer = await fetch(api, { headers: { accept: "application/vnd.github+json", "user-agent": `fleetd/${VERSION}` }, signal: AbortSignal.timeout(SMALL_WAIT_MS) });
    } catch (e) {
      const none = noAnswer(e);
      throw none !== undefined ? new Unreached(`GET \`${api}\`: ${why(e)}`, none) : new Error(`GET \`${api}\`: ${why(e)}`);
    }
    if (!answer.ok) throw new Error(`GET \`${api}\`: ${answer.status} ${answer.statusText}`.trimEnd());
    const release = (await answer.json()) as { assets?: { name: string; url: string }[] };
    const asset = release.assets?.find((a) => a.name === name);
    if (!asset) throw new Error(`\`${name}\` is not in the release at \`${api}\``);
    return asset.url;
  }

  /** A GET of a build from byte `from`, or with undefined of a small file. */
  private async send(url: string, from: number | undefined, api: boolean): Promise<Response> {
    const headers: Record<string, string> = { "user-agent": `fleetd/${VERSION}` };
    if (api) headers.accept = "application/octet-stream";
    if (from !== undefined && from > 0) headers.range = `bytes=${from}-`;
    let answer: Response;
    try {
      answer = await fetch(url, { headers, ...(from === undefined ? { signal: AbortSignal.timeout(SMALL_WAIT_MS) } : {}) });
    } catch (e) {
      const none = noAnswer(e);
      throw none !== undefined ? new Unreached(`GET \`${url}\`: ${why(e)}`, none) : new Again(`GET \`${url}\`: ${why(e)}`);
    }
    const status = `${answer.status} ${answer.statusText}`.trimEnd();
    if (answer.status >= 500 || answer.status === 429) throw new Again(`GET \`${url}\`: ${status}`);
    if (!answer.ok) throw new Final(`GET \`${url}\`: ${status}`);
    const start = from ?? 0;
    const resumed = answer.headers.get("content-range")?.startsWith(`bytes ${start}-`) ?? false;
    if (start > 0 && (answer.status !== 206 || !resumed)) {
      throw new Final(`GET \`${url}\` was cut off at byte ${start}, and the server can't go on from there`);
    }
    return answer;
  }

  private async fetchSmall(url: string, api: boolean): Promise<Uint8Array> {
    const answer = await this.send(url, undefined, api);
    try {
      return new Uint8Array(await answer.arrayBuffer());
    } catch (e) {
      throw new Again(`GET \`${url}\`: ${why(e)}`);
    }
  }

  async get(name: string): Promise<Uint8Array> {
    const url = `${this.base}/${name}`;
    let link: string;
    let none: string | undefined;
    try {
      return await this.fetchSmall(url, false);
    } catch (e) {
      if (e instanceof Final || !(e instanceof Again)) throw new Error(why(e));
      link = e.message;
      if (e instanceof Unreached) none = e.short;
    }
    if (!this.api) throw new Error(none !== undefined ? unreached(url, none) : link);
    try {
      return await this.fetchSmall(await this.apiUrl(name), true);
    } catch (e) {
      // Neither answered at all: this machine's network, not GitHub's downloads.
      if (none !== undefined && e instanceof Unreached) throw new Error(unreached(url, none));
      throw new Error(bothFailed(link, why(e)));
    }
  }

  async stream(name: string, sink: (chunk: Uint8Array) => void | Promise<void>): Promise<void> {
    let url = `${this.base}/${name}`;
    let link: string | undefined;
    let got = 0;
    let tries = 0;
    for (;;) {
      const before = got;
      let cut: string;
      try {
        const answer = await this.send(url, got, link !== undefined);
        // Bun's fetch ends a body cut short without an error: its Content-Length tells.
        const length = Number(answer.headers.get("content-length") ?? Number.NaN);
        const expected = Number.isFinite(length) ? got + length : undefined;
        cut = await (async () => {
          const reader = answer.body!.getReader();
          for (;;) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const stalled = new Promise<"stall">((r) => (timer = setTimeout(() => r("stall"), STALL_MS)));
            let read: { done: true; value?: undefined } | { done: false; value: Uint8Array } | "stall";
            try {
              read = await Promise.race([reader.read(), stalled]);
            } catch (e) {
              return `GET \`${url}\`: ${why(e)}`;
            } finally {
              clearTimeout(timer);
            }
            if (read === "stall") {
              void reader.cancel().catch(() => {});
              return `GET \`${url}\`: operation timed out`;
            }
            if (read.done) return expected !== undefined && got < expected ? `GET \`${url}\`: the body ended at byte ${got} of ${expected}` : "";
            await sink(read.value);
            got += read.value.length;
          }
        })();
        if (cut === "") return;
      } catch (e) {
        if (e instanceof Final) throw new Error(after(link, e.message));
        if (!(e instanceof Again)) throw e;
        if (link === undefined && this.api) {
          try {
            url = await this.apiUrl(name);
          } catch (a) {
            throw new Error(bothFailed(e.message, why(a)));
          }
          link = e.message;
          tries = 0;
          continue;
        }
        cut = e.message;
      }
      tries = got > before ? 1 : tries + 1;
      if (tries > RESUMES) throw new Error(after(link, cut));
      await Bun.sleep(RESUME_WAIT_MS * tries);
    }
  }
}

/** A build's checksums, asset to SHA-256. `pinned`: they are release.json's, and each asset downloads under its pinned
 * name (`pinnedName`); else they are a SHA256SUMS', for assets under their plain names. */
export type Sums = Map<string, string> & { pinned?: boolean };

/** The name a build's asset keeps for good in its release: `<asset>-<first 16 hex digits of its SHA-256>`. */
export const pinnedName = (asset: string, sha256: string) => `${asset}-${sha256.slice(0, 16)}`;

/** The file `asset` downloads as: its pinned name when the sums pin it. */
const fileOf = (s: Sums, asset: string) => (s.pinned ? pinnedName(asset, s.get(asset)!) : asset);

/** The channel's release.json, out of its release.signed: its newest CLI's version, and that build's checksums when
 * it pins them. */
export async function release(feed: Feed): Promise<{ cliVersion?: string; sums?: Sums }> {
  let bytes: Uint8Array;
  try {
    bytes = await signedJson(feed, "release");
  } catch (e) {
    if (e instanceof Failure) throw e;
    if (notThere(e) && signersOf(feed).length > 0) throw new Failure("download", `the release has no ${signedName("release")}, the file fleetd signs a release with: nothing was installed`);
    throw downloadFailure("couldn't read the release", why(e));
  }
  try {
    const v = JSON.parse(new TextDecoder().decode(bytes)) as { cliVersion?: unknown; sha256?: unknown };
    if (v === null || typeof v !== "object") throw new Error("invalid type: expected struct Release");
    const cliVersion = typeof v.cliVersion === "string" ? v.cliVersion : undefined;
    let sums: Sums | undefined;
    if (v.sha256 !== undefined) {
      const listed = v.sha256 as Record<string, unknown>;
      if (listed === null || typeof listed !== "object" || !Object.values(listed).every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))) {
        throw new Error("sha256: expected a SHA-256 per asset");
      }
      sums = Object.assign(new Map(Object.entries(listed as Record<string, string>)), { pinned: true });
    }
    return { ...(cliVersion !== undefined ? { cliVersion } : {}), ...(sums ? { sums } : {}) };
  } catch (e) {
    throw new Failure("download", `the release's release.json is not valid: ${why(e)}`);
  }
}

/** The channel's newest build, its version and its checksums from the same release.json; a release from before pins
 * reads its SHA256SUMS too, where no signature is asked for. */
export async function build(feed: Feed): Promise<{ cliVersion?: string; sums: Sums }> {
  const r = await release(feed);
  return { ...r, sums: r.sums ?? (await sums(feed, r)) };
}

/** The release's checksums: the signed release.json's; its SHA256SUMS only where no signature is asked for. */
export async function sums(feed: Feed, read?: { sums?: Sums }): Promise<Sums> {
  if (signersOf(feed).length > 0) {
    const pinned = (read ?? (await release(feed))).sums;
    if (pinned === undefined) throw new Failure("download", `the release's ${signedName("release")} lists no checksums: nothing was installed`);
    return pinned;
  }
  let bytes: Uint8Array;
  try {
    bytes = await feed.get("SHA256SUMS");
  } catch (e) {
    throw downloadFailure("couldn't read the release's checksums", why(e));
  }
  return parseSums(new TextDecoder().decode(bytes));
}

const notInRelease = (name: string) => new Failure("download", `\`${name}\` is not in the release`);
const downloadFailed = (name: string, e: string) => downloadFailure(`couldn't download \`${name}\``, e);
function downloadFailure(what: string, e: string): Failure {
  return new Failure("download", e.startsWith(GITHUB_FAILING) || e.startsWith(UNREACHED) ? e : `${what}: ${e}`);
}
const notKept = (path: string, e: unknown) => new Failure("install", `couldn't keep the downloaded build at \`${path}\`: ${why(e)}`);

/** A checked download in memory: the asset `s` lists as `name`, its bytes matching its checksum there. */
export async function verified(feed: Feed, s: Sums, name: string): Promise<Uint8Array> {
  if (!s.has(name)) throw notInRelease(name);
  let bytes: Uint8Array;
  try {
    bytes = await feed.get(fileOf(s, name));
  } catch (e) {
    throw downloadFailed(name, why(e));
  }
  matchSums(s, name, sha256Hex(bytes));
  return bytes;
}

/** The newest build's `name` straight into `path`: it lands only when it matches; otherwise `path` is as it was. */
export async function verifiedTo(feed: Feed, name: string, path: string): Promise<void> {
  return checkedTo(feed, (await build(feed)).sums, name, path);
}

/** `verifiedTo` against sums already read. */
export async function checkedTo(feed: Feed, s: Sums, name: string, path: string): Promise<void> {
  if (!s.has(name)) throw notInRelease(name);
  const part = staging(path);
  try {
    const actual = await downloadTo(feed, name, fileOf(s, name), part);
    matchSums(s, name, actual);
    try {
      await rename(part, path);
    } catch (e) {
      throw notKept(path, e);
    }
  } catch (e) {
    await rm(part, { force: true });
    throw e;
  }
}

/** Streams the asset `name`, as the release's `file`, into a new file at `part`, hashing it on the way: its SHA-256.
 * Every write is off the event loop: the disk makes a writer of so much wait once it falls behind. */
async function downloadTo(feed: Feed, name: string, file: string, part: string): Promise<string> {
  let out: Awaited<ReturnType<typeof open>>;
  try {
    await mkdir(dirname(part), { recursive: true });
    out = await open(part, "w", 0o755);
  } catch (e) {
    throw notKept(part, e);
  }
  const sha = new Bun.CryptoHasher("sha256");
  try {
    const sink = async (chunk: Uint8Array) => {
      try {
        for (let at = 0; at < chunk.length; ) at += (await out.write(chunk, at, chunk.length - at)).bytesWritten;
      } catch (e) {
        throw new Error(`couldn't write \`${part}\`: ${why(e)}`);
      }
      sha.update(chunk);
    };
    try {
      if (feed.stream) await feed.stream(file, sink);
      else await sink(await feed.get(file));
    } catch (e) {
      throw downloadFailed(name, why(e));
    }
    try {
      await out.chmod(0o755);
      await out.sync();
    } catch (e) {
      throw notKept(part, e);
    }
  } finally {
    await out.close();
  }
  return sha.digest("hex");
}

function matchSums(s: Map<string, string>, name: string, actual: string): void {
  const expected = s.get(name);
  if (expected === undefined) throw notInRelease(name);
  if (actual !== expected) {
    throw new Failure("checksum", `\`${name}\`: checksum mismatch (expected \`${expected}\`, got \`${actual}\`); nothing was changed`);
  }
}

/** Whether the file at `path` is the build the sums name for `asset`. */
export async function isBuild(path: string, s: Map<string, string>, asset: string): Promise<boolean> {
  const want = s.get(asset);
  if (want === undefined) return false;
  try {
    return (await fileSha256(path)) === want;
  } catch {
    return false;
  }
}

/** `sha256sum` output: `<hex>  <name>` per line (`*<name>` in binary mode). */
export function parseSums(text: string): Sums {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\S+)\s(.*)$/.exec(line);
    if (m) out.set(m[2]!.trimStart().replace(/^\*+/, ""), m[1]!.toLowerCase());
  }
  return out;
}

export const sha256Hex = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
/** A file's SHA-256, read off the event loop a piece at a time (`Bun.file(path).stream()` reads on it). */
export async function fileSha256(path: string): Promise<string> {
  const sha = new Bun.CryptoHasher("sha256");
  const file = await open(path);
  try {
    const piece = Buffer.allocUnsafe(1 << 20);
    for (let n; (n = (await file.read(piece, 0, piece.length, null)).bytesRead) > 0; ) sha.update(piece.subarray(0, n));
  } finally {
    await file.close();
  }
  return sha.digest("hex");
}
export const fileSha256Hex = (path: string) => new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");

/** Which implementation a build is (update/mod.rs `Flavour`): each updates to its own flavour's asset, so a machine
 * changes flavour only when `fleetd update --flavour` says so, or its hub's update names the other one
 * (`NodeUpdate.flavour`, node/update). */
export type Flavour = "rust" | "bun";

/** The flavour this build is. */
export const FLAVOUR: Flavour = "bun";

export function parseFlavour(name: string): Flavour {
  if (name === "rust" || name === "bun") return name;
  throw new Error(`unknown flavour ${JSON.stringify(name)}: use rust or bun`);
}

/** This platform's CLI asset: `fleetd-bun-<os>-<arch>`, this flavour's. */
export const cliAsset = (): string => assetOf(FLAVOUR);

/** This platform's asset of `flavour`: `fleetd-<os>-<arch>` for Rust, `fleetd-bun-<os>-<arch>` for Bun. */
export function assetOf(flavour: Flavour): string {
  const os = process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : undefined;
  if (!arch) throw new Error(`no fleetd release build for ${process.arch === "ia32" ? "x86" : process.arch}`);
  return flavour === "rust" ? `fleetd-${os}-${arch}` : `fleetd-bun-${os}-${arch}`;
}

/** The Rust session host that Bun builds before the TypeScript one kept beside them (`fleetd-session-host`). */
export const helperPath = (exe: string) => join(dirname(exe), "fleetd-session-host");

/** Where an update keeps the session host it replaced, beside the previous binary `prev`, for `restore`. */
export const keptHelper = (prev: string) => `${prev}.session-host`;

/** Retires the Rust session host beside `exe`: this build hosts sessions itself, so none is downloaded any more. With
 * `prev`, the update's previous binary, it is kept beside that (`keptHelper`) so a rollback to a build that needs it
 * puts both back; one kept by an earlier update goes first. Without, it goes. Hosts already running from it carry on:
 * they run from the node's pinned copy, or from the file itself, which a rename or unlink doesn't stop. */
export function retireHelper(exe: string, prev?: string): void {
  const path = helperPath(exe);
  if (prev !== undefined) rmSync(keptHelper(prev), { force: true });
  if (!existsSync(path)) return;
  if (prev === undefined) {
    rmSync(path, { force: true });
    return;
  }
  try {
    mkdirSync(dirname(prev), { recursive: true });
    renameSync(path, keptHelper(prev));
  } catch (e) {
    throw new Failure("install", `couldn't keep the session host for a rollback: ${errText(e)}; nothing was changed`);
  }
}

/** The installed binary this process was started from: the path the services name. */
export function installedExe(): string {
  const exe = process.execPath.replace(/ \(deleted\)$/, "");
  try {
    return realpathSync(exe);
  } catch {
    return exe;
  }
}

export { keepRunningBinary, runningBinary } from "./running.ts";

/** The file beside `path` that a new one is written to before it is renamed over `path`. */
export const staging = (path: string) => join(dirname(path), `.${basename(path)}.new`);

/** Writes a sibling file and renames it over `path`; never writes into the old file. */
export function replaceFile(path: string, bytes: Uint8Array | string): void {
  replaceWith(path, (fd) => void writeSync(fd, typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes));
}

/** `replaceFile` with a copy of the file at `from`. */
export function replaceFileFrom(path: string, from: string): void {
  const tmp = staging(path);
  try {
    copyFileSync(from, tmp);
    chmodSync(tmp, 0o755);
    const fd = openSync(tmp, "r+");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

function replaceWith(path: string, fill: (fd: number) => void): void {
  const tmp = staging(path);
  try {
    const fd = openSync(tmp, "w", 0o755);
    try {
      fill(fd);
      chmodSync(tmp, 0o755);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Keeps `previous` at `prev`, then puts a copy of the build at `next` at `exe`. Either failing leaves `exe` as it was. */
export function swap(exe: string, next: string, previous: Uint8Array, prev: string): void {
  const install = (what: string, e: unknown) => new Failure("install", `couldn't ${what}: ${errText(e)}; nothing was changed`);
  try {
    mkdirSync(dirname(prev), { recursive: true });
    replaceFile(prev, previous);
  } catch (e) {
    throw install("keep the previous binary", e);
  }
  try {
    replaceFileFrom(exe, next);
  } catch (e) {
    throw install(`replace ${exe}`, e);
  }
}

/** Puts the binary `swap` kept back at `exe`, and the session host `updateHelper` kept beside it, if it kept one. */
export function restore(exe: string, prev: string): void {
  replaceFileFrom(exe, prev);
  if (existsSync(keptHelper(prev))) replaceFileFrom(helperPath(exe), keptHelper(prev));
}

/** An io error's words as Rust prints them: "No such file or directory (os error 2)". */
export function errText(e: unknown): string {
  const err = e as NodeJS.ErrnoException;
  const msgs: Record<string, [string, number]> = {
    ENOENT: ["No such file or directory", 2],
    EACCES: ["Permission denied", 13],
    EEXIST: ["File exists", 17],
    ENOSPC: ["No space left on device", 28],
    ETXTBSY: ["Text file busy", 26],
    EROFS: ["Read-only file system", 30],
  };
  const known = err?.code ? msgs[err.code] : undefined;
  return known ? `${known[0]} (os error ${known[1]})` : why(e);
}
