// `fleetd vault …` on the hub (vault-design §2): the vault's root key, where it's kept, and its recovery code. It reads
// the key file beside the hub's home and the hub's database directly (WAL makes that safe while the hub runs); a
// passphrase or a recovery code is typed at the terminal without showing, or read from stdin when that is a pipe or
// a file, and never taken from the command line, so it stays off the screen and out of shell history.
import { existsSync } from "node:fs";
import { Cancelled, readHidden } from "./tty.ts";
import { ArgError, parse } from "./args.ts";
import { isLiveHubHome, liveHubRefusal, resolveHome } from "./common.ts";
import { type CliResult, err, ok } from "./result.ts";
import { noWorkspaceHere, openHub } from "./store.ts";
import { localWorkspace } from "./login.ts";
import { VAULT_USAGE } from "./usages.ts";
import { checkOpens, rewrap } from "../hub/vault/crypto.ts";
import { keyDir, keyFromRecoveryCode, type KeyMode, recoveryCode, VaultKeyError, VaultKeys } from "../hub/vault/keys.ts";


const fail = (code: number, message: string) => err(code, `fleetd: ${message}\n`);
const RESTART = "Restart the workspace so it reads the key again: fleetd workspace restart (or fleetd workspace start, for one run by hand).";

/**
 * A passphrase or a recovery code: typed at a terminal, it never shows; from a pipe or a file it is stdin's next line,
 * undefined when there is none. Ctrl-C or Ctrl-D at the terminal throws Cancelled, before anything was changed.
 */
async function secretLine(prompt: string): Promise<string | undefined> {
  const line = await readHidden(prompt);
  if (line === undefined && process.stdin.isTTY) throw new Cancelled();
  return line;
}

/** The key set as the hub would load it; a passphrase-kept one is opened with a passphrase from stdin. */
async function loaded(home: string): Promise<VaultKeys> {
  const keys = new VaultKeys(keyDir(home));
  await keys.load(false);
  if (keys.mode === "passphrase") {
    const pass = await secretLine("Vault passphrase: ");
    if (pass === undefined || !keys.unlock(pass)) throw new VaultKeyError("vault_locked", "that passphrase doesn't open the vault key");
  }
  return keys;
}

/** Key `id`'s check blob, as the workspace recorded it. */
function check(home: string, id: string): Uint8Array {
  const db = openHub(home);
  try {
    const row = db.conn.query<{ check_blob: Uint8Array }, [string]>("SELECT check_blob FROM vault_keys WHERE key_id = ?").get(id);
    return new Uint8Array(row?.check_blob ?? []);
  } finally {
    db.conn.close();
  }
}

/**
 * Seals every item of key `id` that opens under `stand` (the key made in place of the lost one) under `right`, in one
 * transaction; those sealed under `right` already stay. How many it sealed again.
 */
function reseal(home: string, id: string, stand: Uint8Array, right: Uint8Array): number {
  const db = openHub(home);
  try {
    return db.conn.transaction(() => {
      const rows = db.conn
        .query<{ item_id: string; version: number; sealed: Uint8Array }, [string]>("SELECT item_id, version, sealed FROM vault_items WHERE key_id = ?")
        .all(id);
      let n = 0;
      for (const row of rows) {
        const sealed = rewrap(stand, right, id, { itemId: row.item_id, version: row.version }, new Uint8Array(row.sealed));
        if (!sealed) continue;
        db.conn.query("UPDATE vault_items SET sealed = ? WHERE item_id = ? AND version = ?").run(sealed, row.item_id, row.version);
        n++;
      }
      return n;
    })();
  } finally {
    db.conn.close();
  }
}

export async function vaultCommand(argv: string[]): Promise<CliResult> {
  const [command, ...rest] = argv;
  const args = parse(rest, { options: { home: "str", store: "str", force: "bool" }, positionals: false });
  if (args instanceof ArgError) return fail(2, `${args.message}\n\nusage:\n${VAULT_USAGE}`);
  const home = resolveHome(args.str("home"));
  // Each of these writes the vault's key or its row, or shows what opens it.
  if (isLiveHubHome(home)) return fail(1, liveHubRefusal("The vault's key"));
  if (!localWorkspace(home)) return fail(1, noWorkspaceHere(home));
  try {
    switch (command) {
      case "key": {
        const mode = args.str("store") as KeyMode | undefined;
        if (mode !== "file" && mode !== "keyring" && mode !== "passphrase") return fail(2, `--store must be file, keyring or passphrase\n\nusage:\n${VAULT_USAGE}`);
        const keys = await loaded(home);
        let pass: string | undefined;
        if (mode === "passphrase") {
          pass = await secretLine("New passphrase (12 characters or more): ");
          const again = await secretLine("Again: ");
          if (pass === undefined || pass !== again) return fail(1, "the two passphrases differ");
        }
        await keys.store(mode, pass);
        return ok(`The vault key is now kept ${mode === "file" ? `in ${keys.path}` : mode === "keyring" ? "in this machine's keychain" : "in a passphrase-locked file"}. ${RESTART}\n`);
      }
      case "recovery-code": {
        const keys = await loaded(home);
        const code = recoveryCode(keys.active().key);
        const db = openHub(home);
        try {
          db.conn.query("INSERT INTO vault_settings (key, value) VALUES ('recovery_saved_ms', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(String(Date.now()));
        } finally {
          db.conn.close();
        }
        return ok(`${code}\n\nKeep this somewhere other than the workspace. With a copy of the workspace's database, it opens every item in the vault.\n`);
      }
      case "restore-key": {
        const line = await secretLine("Recovery code: ");
        const key = line === undefined ? undefined : keyFromRecoveryCode(line);
        if (!key) return fail(1, "that isn't a recovery code: check it and type it again");
        const db = openHub(home);
        let hit: { key_id: string; created_ms: number } | undefined;
        try {
          const rows = db.conn
            .query<{ key_id: string; created_ms: number; retired_ms: number | null; check_blob: Uint8Array }, []>(
              "SELECT key_id, created_ms, retired_ms, check_blob FROM vault_keys",
            )
            .all();
          const match = rows.find((r) => checkOpens(key, r.key_id, new Uint8Array(r.check_blob)));
          // A rotated-away key opens nothing the vault holds now: its code is stale.
          if (match?.retired_ms !== null && match?.retired_ms !== undefined) {
            return fail(1, `that code is for the vault key ${match.key_id}, retired by a rotation: use the code saved after the rotation`);
          }
          hit = match;
        } finally {
          db.conn.close();
        }
        if (!hit) return fail(1, "that code isn't the key this vault was locked with");
        const found = hit;
        const keys = new VaultKeys(keyDir(home));
        // A key made in place of a lost one (an older workspace did, under the same id): what was saved under it since
        // is sealed again under the restored key, so nothing is lost.
        let stand: Uint8Array | undefined;
        if (existsSync(keys.path) && !args.flag("force")) {
          let held: Uint8Array | undefined;
          try {
            await keys.load(false);
            held = keys.locked ? undefined : keys.key(found.key_id);
          } catch {}
          if (held && checkOpens(held, found.key_id, check(home, found.key_id))) return ok(`The vault key ${found.key_id} is already in place.\n`);
          if (!held || keys.all().length !== 1) return fail(1, `${keys.path} holds another key: move it aside or run with --force to replace it`);
          stand = held;
        }
        const resealed = stand ? reseal(home, found.key_id, stand, key) : 0;
        await keys.restore(found.key_id, key, found.created_ms);
        key.fill(0);
        const kept = resealed > 0 ? ` ${resealed === 1 ? "1 item" : `${resealed} items`} saved while it was missing ${resealed === 1 ? "is" : "are"} locked with it again.` : "";
        return ok(`The vault key ${found.key_id} is back in ${keys.path}.${kept} ${RESTART}\n`);
      }
      default:
        return fail(2, `unknown vault command '${command ?? ""}'\n\nusage:\n${VAULT_USAGE}`);
    }
  } catch (e) {
    if (e instanceof VaultKeyError) return fail(1, e.message);
    if (e instanceof Cancelled) return fail(1, "cancelled; nothing was changed");
    throw e;
  }
}
