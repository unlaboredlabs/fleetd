// The number of the fleetd build this service was made with (release.version-scheme): its 0.MINOR.PATCH, as fleetd's
// rollout lists it for that commit, so GET /version and /app's ready frame name the same number the hubs, CLI and apps show. Looked up in the
// background only (at start, and again after a miss, at most once a minute), never on a request's path: fleetd's
// rollout gate and the service's deploy poll /version, and a slow or failing GitHub must not slow or fail them.
// Until a lookup has an answer, there is no version to name.
//
// The rollout is read out of the edge release's rollout.signed (fleetd's .github/release/sign.sh): rollout.json's
// bytes under a signature of fleetd's release key, checked with fleetd's own check against the certificates its
// programs hold (`fleetd/update/signed`), as `fleetd update` reads it, and never an older one than was read before:
// by this process, and for the teams' machines by any instance (src/machines/node_update.ts `newestAmong`).
// rollout.json beside it is never read.
import { RELEASE_CERTS, verifySigned } from "fleetd/update/signed";

export const ROLLOUT_URL = "https://github.com/unlaboredlabs/fleetd/releases/download/edge/rollout.signed";

/** The serial of the newest rollout read: fleetd's release job gives every rollout it writes a higher one. */
export interface Newest {
  serial: number;
}
/** This process's: the machines' build and the build number read past the same one. */
const NEWEST: Newest = { serial: 0 };

/** Notes a serial as read where others who read the rollout note theirs, and gives the newest noted there. */
export type Among = (serial: number) => Promise<number>;

/**
 * fleetd's rollout, out of rollout.signed at `url` once one of `certs` signed it. Throws when the file doesn't answer
 * within `timeoutMs`, isn't signed by one of them, doesn't hold JSON, or is an older rollout than `newest` has read
 * (GitHub's downloads serve an older copy for a while) or than `among` holds: whoever asks keeps what it read
 * before, as fleetd's own programs do, so a halt or a pull that was read stays read. With `among`, a rollout is taken
 * only once its serial is noted there: when that fails, it throws too.
 */
export async function readRollout(
  timeoutMs: number,
  fetcher: typeof fetch = fetch,
  url = ROLLOUT_URL,
  certs: readonly string[] = RELEASE_CERTS,
  newest: Newest = NEWEST,
  among?: Among,
): Promise<unknown> {
  const answer = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!answer.ok) throw new Error(`rollout.signed answered ${answer.status}`);
  const rollout = JSON.parse(new TextDecoder().decode(verifySigned("rollout", new Uint8Array(await answer.arrayBuffer()), certs))) as unknown;
  const given = (rollout as { serial?: unknown } | null)?.serial;
  const serial = typeof given === "number" && Number.isSafeInteger(given) && given > 0 ? given : 0;
  const older = (than: number) => new Error(`rollout.signed is an older rollout (serial ${serial}) than the one read before (serial ${than})`);
  if (serial < newest.serial) throw older(newest.serial);
  const most = among ? Math.max(serial, await among(serial)) : serial;
  newest.serial = Math.max(newest.serial, most);
  if (serial < most) throw older(most);
  return rollout;
}

const TIMEOUT_MS = 5_000;
/** After a miss (unreachable, not listed yet), the next request starts another lookup no sooner than this. */
export const RETRY_MS = 60_000;

export interface PinBuild {
  /** The commit's build number, once a lookup found it. */
  get(): string | undefined;
}

/** The build of `commit` from the signed rollout at `url`, kept once found; "dev" (an unbuilt checkout) has none. */
export function pinBuild(commit: string, now: () => number, fetcher: typeof fetch = fetch, url = ROLLOUT_URL): PinBuild {
  let found: string | undefined;
  let busy = false;
  let triedAt = Number.NEGATIVE_INFINITY;
  const look = () => {
    if (found !== undefined || busy || commit === "dev") return;
    busy = true;
    triedAt = now();
    void (async () => {
      try {
        const rollout = (await readRollout(TIMEOUT_MS, fetcher, url)) as { builds?: { build?: unknown; commit?: unknown }[] };
        const build = rollout.builds?.find((b) => b.commit === commit)?.build;
        if (typeof build === "string" && /^[0-9][0-9.]{0,31}$/.test(build)) found = build;
      } catch {
        // Unreachable, not signed by fleetd or not JSON: the next request after RETRY_MS looks again.
      } finally {
        busy = false;
      }
    })();
  };
  look();
  return {
    get() {
      if (found === undefined && now() - triedAt >= RETRY_MS) look();
      return found;
    },
  };
}
