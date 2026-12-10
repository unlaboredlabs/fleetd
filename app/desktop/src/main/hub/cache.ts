// The renderer's disk cache of the last hub data it saw (src/renderer/src/data/cache.ts), kept as the text it wrote.
// Main checks only the envelope: the version, the size, and that it is for the hub this app is paired with, so a
// cache never outlives its pairing or shows one hub's projects while paired with another.
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { HUB_CACHE_MAX_BYTES, HUB_CACHE_VERSION } from "../../shared/cache";

const ENVELOPE_PREFIX = `{"version":${String(HUB_CACHE_VERSION)},"hub":"`;

/** Reads the hub string from the standard `encodeCache` prefix without JSON-parsing a multi-megabyte body. */
const fastCacheHub = (text: string): string | undefined => {
  if (!text.startsWith(ENVELOPE_PREFIX) || !text.endsWith("}")) return undefined;
  let i = ENVELOPE_PREFIX.length;
  const limit = Math.min(text.length, ENVELOPE_PREFIX.length + 2048);
  while (i < limit) {
    const ch = text.charCodeAt(i);
    if (ch === 92 /* \ */) {
      i += 2;
      continue;
    }
    if (ch === 34 /* " */) {
      const next = text.charCodeAt(i + 1);
      if (next !== 44 /* , */ && next !== 125 /* } */) return undefined;
      try {
        const hub: unknown = JSON.parse(text.slice(ENVELOPE_PREFIX.length - 1, i + 1));
        return typeof hub === "string" && hub !== "" ? hub : undefined;
      } catch {
        return undefined;
      }
    }
    i++;
  }
  return undefined;
};

/** The cache's hub, when `text` is a cache this app can read. */
export const cacheHub = (text: string): string | undefined => {
  if (text.length > HUB_CACHE_MAX_BYTES) return undefined;
  if (text.length * 3 > HUB_CACHE_MAX_BYTES && Buffer.byteLength(text, "utf8") > HUB_CACHE_MAX_BYTES) return undefined;
  const fast = fastCacheHub(text);
  if (fast !== undefined) return fast;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object") return undefined;
    const { version, hub } = parsed as { version?: unknown; hub?: unknown };
    return version === HUB_CACHE_VERSION && typeof hub === "string" && hub !== "" ? hub : undefined;
  } catch {
    return undefined;
  }
};

export class HubCacheFile {
  readonly #path: string;
  #pending: Promise<void> = Promise.resolve();
  #epoch = 0;

  constructor(path: string) {
    this.#path = path;
  }

  /** The cache for `hub`, or null: none, unreadable, or another hub's. */
  read(hub: string): string | null {
    try {
      const text = readFileSync(this.#path, "utf8");
      return cacheHub(text) === hub ? text : null;
    } catch {
      return null;
    }
  }

  /** Non-blocking read of the cache for `hub`, waiting on any in-flight write so read-after-write is consistent. */
  async readAsync(hub: string): Promise<string | null> {
    await this.#pending;
    try {
      const text = await readFile(this.#path, "utf8");
      return cacheHub(text) === hub ? text : null;
    } catch {
      return null;
    }
  }

  /** Keeps `text` when it is a cache for `hub`; a failed write only costs the next launch its offline view. */
  write(text: string, hub: string): void {
    if (cacheHub(text) !== hub) return;
    try {
      const tmp = `${this.#path}.tmp`;
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, this.#path);
    } catch {
      // As above.
    }
  }

  /** Non-blocking serialized write so main never stalls on megabyte disk I/O; skipped if `clear()` ran meanwhile. */
  writeAsync(text: string, hub: string): Promise<void> {
    if (cacheHub(text) !== hub) return Promise.resolve();
    const epoch = this.#epoch;
    const run = async (): Promise<void> => {
      if (this.#epoch !== epoch) return;
      try {
        const tmp = `${this.#path}.tmp`;
        await writeFile(tmp, text, { mode: 0o600 });
        if (this.#epoch !== epoch) {
          rmSync(tmp, { force: true });
          return;
        }
        await rename(tmp, this.#path);
      } catch {
        // As above.
      }
    };
    this.#pending = this.#pending.then(run, run);
    return this.#pending;
  }

  clear(): void {
    this.#epoch += 1;
    rmSync(this.#path, { force: true });
    rmSync(`${this.#path}.tmp`, { force: true });
  }
}
