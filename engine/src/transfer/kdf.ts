// The file's key, made and opened off the event loop. The package's seal.ts (`newSecrets`, `openSecrets`) runs scrypt
// synchronously, which on a hub blocks only the CLI that asked; here it would hold every team's requests on the
// instance (about 170 ms and 128 MiB at fleetd export's cost). These are the same two steps on libuv's thread pool:
// scrypt, then the AES-256-GCM wrap of a random key, with seal.ts's parameters and binding, so a file either side
// writes opens on the other (test/transfer/kdf.test.ts holds them to the package's). One at a time per instance,
// held on the service, and each a team's turn (`kdfTurn`, ./runs.ts).
import { randomBytes, scrypt } from "node:crypto";
import type { HubExportKdf, HubExportSecrets } from "fleetd/contracts";
import { KDF_N } from "fleetd/hub/transfer/seal";
import { gcmOpen, gcmSeal, newKey } from "fleetd/hub/vault/crypto";
import { perInstance, type Service } from "../area.ts";

/** seal.ts's binding of the wrapped key. */
const WRAP_AAD = Buffer.from("fleetd-export/key/1");
/** What `fleetd export` writes, and the most this service opens: N, r and p. */
export const KDF_R = 8;
export const KDF_P = 1;

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

/**
 * The cost of a key this instance makes: fleetd export's. Set lower only by a test, on its own instance: no request
 * can reach it, and a key is opened at the cost its file names, within KDF_N, KDF_R and KDF_P.
 */
export const kdfCost = perInstance((): { n: number } => ({ n: KDF_N }));

/** This instance's scrypt in progress: the next waits for it. */
const queue = perInstance((): { tail: Promise<unknown> } => ({ tail: Promise.resolve() }));

function derive(service: Service, passphrase: string, kdf: HubExportKdf): Promise<Uint8Array> {
  if (!(kdf.alg === "scrypt" && Number.isInteger(kdf.N) && kdf.N >= 2 && kdf.N <= KDF_N && (kdf.N & (kdf.N - 1)) === 0 && kdf.r >= 1 && kdf.r <= KDF_R && kdf.p >= 1 && kdf.p <= KDF_P)) {
    return Promise.reject(new Error("the export's key derivation isn't one this service runs"));
  }
  const q = queue(service);
  const run = q.tail.then(
    () =>
      new Promise<Uint8Array>((resolve, reject) =>
        scrypt(passphrase.normalize("NFC"), unb64(kdf.salt), 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * kdf.N * kdf.r + 1024 * 1024 }, (error, key) =>
          error ? reject(error) : resolve(new Uint8Array(key)),
        ),
      ),
  );
  q.tail = run.catch(() => {});
  return run;
}

/** A fresh key for an export and what its header keeps of it, as seal.ts `newSecrets`. */
export async function newSecrets(service: Service, passphrase: string, n = kdfCost(service).n): Promise<{ key: Uint8Array; secrets: HubExportSecrets }> {
  const kdf: HubExportKdf = { alg: "scrypt", N: n, r: KDF_R, p: KDF_P, salt: b64(randomBytes(16)) };
  const kek = await derive(service, passphrase, kdf);
  try {
    const key = newKey();
    return { key, secrets: { kdf, wrapped: b64(gcmSeal(kek, key, WRAP_AAD)) } };
  } finally {
    kek.fill(0);
  }
}

/** The export's key; null for another passphrase, as seal.ts `openSecrets`. */
export async function openSecrets(service: Service, secrets: HubExportSecrets, passphrase: string): Promise<Uint8Array | null> {
  const kek = await derive(service, passphrase, secrets.kdf);
  try {
    const key = gcmOpen(kek, unb64(secrets.wrapped), WRAP_AAD);
    return key?.length === 32 ? key : null;
  } finally {
    kek.fill(0);
  }
}
