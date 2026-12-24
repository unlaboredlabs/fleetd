// A Vault value the hub sends with one approved command (`gated_run`), for a variable kept for the orders that name
// it: no agent's file holds it, so the node can't read it there. The hub seals it to the run's machine once a person
// approved the command, and the seal holds the run it is for: the request, its command, its folder and the entry it
// fills. The node opens it only for that same run, hands it to the command's environment and keeps it nowhere.
import { createHash } from "node:crypto";
import { seal } from "./sealed_box_core.ts";

/** The secret key an approved command's entry reads a bot's Vault variable under, by its `envName`. */
export const VAULT_ENV_KEY = "vault.env";

/** The one run a sent value is for, as both ends name it. */
export type SentFor = { requestId: string; argv: string[]; cwd: string; name: string; envName: string };

/** A digest of `run`: equal only for the same request, command, folder and entry. */
export function runDigest(run: SentFor): string {
  return createHash("sha256").update(JSON.stringify([run.requestId, run.argv, run.cwd, run.name, run.envName])).digest("hex");
}

/** `value` sealed to the machine's box key for `run` alone, base64. */
export function sealForRun(boxPubKey: Uint8Array, run: SentFor, value: string): string {
  return Buffer.from(seal(boxPubKey, Buffer.from(JSON.stringify({ run: runDigest(run), value })))).toString("base64");
}

/** The value `sealed` holds when it was sealed for `run`; undefined for another run's, or one this key can't open. */
export function openForRun(open: (sealed: Uint8Array) => Uint8Array | null, run: SentFor, sealed: string): string | undefined {
  const plain = open(Buffer.from(sealed, "base64"));
  if (!plain) return undefined;
  try {
    const sent = JSON.parse(Buffer.from(plain).toString("utf8")) as { run?: unknown; value?: unknown };
    return sent.run === runDigest(run) && typeof sent.value === "string" ? sent.value : undefined;
  } catch {
    return undefined;
  }
}
