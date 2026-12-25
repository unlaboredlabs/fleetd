// The AppImage's own check of an update it downloaded, as Squirrel.Mac checks the Mac's: the file is installed only
// when fleetd's signed rollout (rollout.signed beside the feed, fleetd/src/update/signed.ts) lists its SHA-256 for
// the version the feed named. The feed's own sha512 says only that the download is whole. The rollout lists every
// build's Linux app under `appVersion` and `appSha256` before its feeds go up (.github/release/rollout.ts `add`).
// Kept free of electron, so it is unit-tested on its own.
import { createHash } from "node:crypto";
import { closeSync, createReadStream, openSync, readSync } from "node:fs";
import { verifySignedBy } from "../../../../fleetd/src/update/signed_check.ts";

/** The AppImage, as a release and its rollout name it. */
export const LINUX_APP = "fleetd-desktop-linux-x86_64.AppImage";

/**
 * The SHA-256s the signed rollout `file` lists for the Linux app `version`, once one of `certs` signed it: every
 * build that carries that app lists it. Throws when the file isn't signed by one of them or isn't a rollout; empty
 * when it lists no such app.
 */
export function listedSums(file: Uint8Array, version: string, certs: readonly string[]): Set<string> {
  const rollout = JSON.parse(new TextDecoder().decode(verifySignedBy("rollout", file, certs))) as { builds?: unknown } | null;
  const sums = new Set<string>();
  for (const b of Array.isArray(rollout?.builds) ? (rollout.builds as unknown[]) : []) {
    const listed = b as { appVersion?: unknown; appSha256?: Record<string, unknown> | null } | null;
    const sum = listed?.appVersion === version ? listed.appSha256?.[LINUX_APP] : undefined;
    if (typeof sum === "string" && /^[0-9a-f]{64}$/u.test(sum)) sums.add(sum);
  }
  return sums;
}

/** A file's SHA-256, read as it goes: the app stays responsive meanwhile. */
export const sha256 = (path: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });

/** The same, before this call returns: for the install, which a quit can't wait for. Null when it can't be read. */
export function sha256Now(path: string): string | null {
  try {
    const fd = openSync(path, "r");
    try {
      const hash = createHash("sha256");
      const chunk = Buffer.allocUnsafe(1 << 20);
      for (let n = readSync(fd, chunk); n > 0; n = readSync(fd, chunk)) hash.update(chunk.subarray(0, n));
      return hash.digest("hex");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** A downloaded update's check: the SHA-256 it holds, which the signed rollout lists, or why it isn't installed, in
 * words for the page. */
export type Checked = { readonly ok: true; readonly sha256: string } | { readonly ok: false; readonly reason: string };

export const NOT_REACHED = "fleetd's signed release list didn't answer, so the update wasn't installed. fleetd checks again by itself.";
export const NOT_LISTED = "fleetd's signed release list doesn't name this update yet, so it wasn't installed. fleetd checks again by itself.";
export const NOT_SIGNED = "The downloaded update isn't signed by fleetd, so it wasn't installed.";

/**
 * Checks the downloaded AppImage at `path`, which the feed at `feed` offered as `version`, against the rollout.signed
 * beside that feed. Never rejects; what it refuses and why is also logged. Nothing is kept of a refusal: the next
 * check of the feed finds the download again and checks it afresh.
 */
export async function checkDownload(feed: string, version: string, path: string, certs: readonly string[], fetcher: typeof fetch = fetch): Promise<Checked> {
  const refuse = (reason: string, why: string): Checked => {
    console.warn(`update: ${version} wasn't installed: ${why}`);
    return { ok: false, reason };
  };
  let file: Uint8Array;
  try {
    const answer = await fetcher(`${feed}/rollout.signed`, { signal: AbortSignal.timeout(15_000) });
    if (!answer.ok) return refuse(answer.status === 404 ? NOT_SIGNED : NOT_REACHED, `rollout.signed answered ${answer.status}`);
    file = new Uint8Array(await answer.arrayBuffer());
  } catch (error) {
    return refuse(NOT_REACHED, `rollout.signed wasn't read (${error instanceof Error ? error.message : String(error)})`);
  }
  let sums: Set<string>;
  try {
    sums = listedSums(file, version, certs);
  } catch (error) {
    return refuse(NOT_SIGNED, error instanceof Error ? error.message : String(error));
  }
  if (sums.size === 0) return refuse(NOT_LISTED, `the signed rollout lists no ${LINUX_APP} of that version`);
  let sum: string;
  try {
    sum = await sha256(path);
  } catch (error) {
    return refuse(NOT_SIGNED, `the download wasn't read (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!sums.has(sum)) return refuse(NOT_SIGNED, `its SHA-256 is ${sum}, and the signed rollout lists ${[...sums].join(", ")}`);
  return { ok: true, sha256: sum };
}

/** What electron-updater's AppImage updater is to this check: its install, and the file it would install. */
interface Installs {
  install(isSilent?: boolean, isForceRunAfter?: boolean): boolean;
}

/**
 * Makes `updater` install only a file this app checked: `allow` names one (a path and the SHA-256 checkDownload found
 * in it), and every install, the quit's and "Restart to update"'s alike, first reads the file it is about to move
 * into place and goes on only when it is that path and still holds those bytes. Anything else installs nothing, and
 * the app carries on as it runs.
 */
export function installOnlyChecked(updater: Installs, pending: () => string | null): { allow: (path: string, sha256: string) => void } {
  let allowed: { path: string; sha256: string } | null = null;
  const install = updater.install.bind(updater);
  updater.install = (isSilent?: boolean, isForceRunAfter?: boolean): boolean => {
    const path = pending();
    if (path === null || allowed === null || allowed.path !== path || sha256Now(path) !== allowed.sha256) {
      console.warn(`update: not installed: ${path ?? "no download"} isn't a file this app checked against fleetd's signed rollout`);
      return false;
    }
    return install(isSilent, isForceRunAfter);
  };
  return { allow: (path, sha256) => void (allowed = { path, sha256 }) };
}
