// Sealed secrets from the hub (`secret_deliver`): open the box with the node's
// X25519 key, write the sink under the command roots (mode 0600, atomically) and answer with its fingerprint.
// Approved commands (`gated_run`) read the values back from those sinks, so a value never crosses the hub in either
// direction. `<node home>/secret-sinks.json` remembers which sink holds which secret key; it holds no values. A bot's
// Vault variable kept for the orders that name it is in no file here: the hub sends it with the one approved run that
// names it (`sentSecret`).
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { confine, runConfined } from "../cmd/index.ts";
import type { NodeBoxKey } from "../identity.ts";
import { headUtf16, scrubbedEnv } from "../util.ts";
import { openForRun } from "../../shared/gated_secret.ts";
import type { GatedResult, GatedRun, SecretDeliver, SecretEnvEntry, SecretResult } from "../wire.ts";
import { deliverOrderVar, orderVar, orderVarNames, ordersHolding, projectVar } from "./env.ts";
import { fingerprintOf, writeAtomic } from "./files.ts";
import { parseSecretSink } from "./sink.ts";

export type SecretsContext = {
  machineId: string;
  /** Directories sinks and approved commands must be under. */
  roots: string[];
  /** The node home, where the sink index lives. */
  home: string;
  /** Absent: this node takes no secrets. */
  boxKey?: NodeBoxKey;
  orderDelivered?: (projectId: string, orderId: string, name: string) => void;
};

const INDEX_FILE = "secret-sinks.json";
type SinkRecord = { kind: "env" | "file"; path: string; envName?: string };

export { parseSecretSink, type ParsedSink, type SinkKind } from "./sink.ts";

/** The variable an `env:` sink writes for a key without `--env-name`: `stripe.test_key` is `STRIPE_TEST_KEY`. */
export function secretEnvName(secretKey: string): string | undefined {
  const name = secretKey.toUpperCase().replace(/[.-]/g, "_");
  return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) ? name : undefined;
}

function readIndex(home: string): Record<string, SinkRecord> {
  const file = join(home, INDEX_FILE);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, SinkRecord>) : {};
}

/** The real path a sink file may be written at: its directory is under one of `roots`, and the file, if it exists, is
 * a regular file rather than a symlink that could point anywhere. With `create`, folders missing on the way are made
 * (0700), only below the nearest one that exists and is itself under `roots`. */
export function confineSink(file: string, roots: string[], create = false): string | { refused: string } {
  const parent = dirname(file) || "/";
  if (create) {
    const made = makeSinkDirs(parent, roots);
    if (made !== undefined) return { refused: made.replace(" runs commands in ", " writes secrets in ") };
  }
  const dir = confine(parent, roots);
  if (typeof dir !== "string") return { refused: dir.refused.replace(" runs commands in ", " writes secrets in ") };
  const target = join(dir, basename(file));
  try {
    if (!lstatSync(target).isFile()) return { refused: `${file} exists and is not a regular file` };
  } catch {}
  return target;
}

/** Makes `dir`'s missing folders (0700), one at a time below its nearest existing ancestor, once that ancestor is
 * confined to `roots`; why not, else undefined. A sink path has no `.` or `..` part (parseSecretSink), so each folder
 * made is inside that ancestor, and `confine` checks the whole path again after. */
function makeSinkDirs(dir: string, roots: string[], checkOnly = false): string | undefined {
  const missing: string[] = [];
  let at = dir;
  while (!existsSync(at)) {
    if (checkOnly) {
      try {
        if (lstatSync(at, { throwIfNoEntry: false })) return `${at} is not a usable directory`;
      } catch (error) {
        return `cannot check ${at}: ${ioCode(error)}`;
      }
    }
    const up = dirname(at);
    if (up === at) return `${dir} does not exist on this machine`;
    missing.unshift(basename(at));
    at = up;
  }
  if (!checkOnly && missing.length === 0) return undefined;
  const base = confine(at, roots);
  if (typeof base !== "string") return base.refused;
  if (checkOnly) {
    try {
      accessSync(base, constants.W_OK | constants.X_OK);
      return undefined;
    } catch (error) {
      return `cannot write in ${base}: ${ioCode(error)}`;
    }
  }
  let made = base;
  for (const part of missing) {
    made = join(made, part);
    try {
      mkdirSync(made, { mode: 0o700 });
    } catch (error) {
      if (ioCode(error) !== "EEXIST") return `could not make ${made}: ${ioCode(error)}`;
    }
  }
  return undefined;
}

export function checkSecretSink(text: string, ctx: Pick<SecretsContext, "machineId" | "roots">): string | undefined {
  const sink = parseSecretSink(text);
  if (!sink || sink.machineId !== ctx.machineId || (sink.kind !== "env" && sink.kind !== "file")) return "Not a file or env sink on this machine.";
  const parent = dirname(sink.path);
  const why = makeSinkDirs(parent, ctx.roots, true);
  if (why !== undefined || !existsSync(parent)) return why?.replace(" runs commands in ", " writes secrets in ");
  const target = confineSink(sink.path, ctx.roots);
  return typeof target === "string" ? undefined : target.refused;
}

const linePrefix = (line: string, name: string) =>
  line.startsWith(`${name}=`) ? "" : line.startsWith(`export ${name}=`) ? "export " : undefined;

/** `existing` with `name`'s line set to `value`: the first line for `name` replaced in place (keeping an `export `
 * prefix), later duplicates dropped, a missing one appended. */
export function envFileWith(existing: string, name: string, value: string): string {
  const lines = existing === "" ? [] : existing.replace(/\n$/, "").split("\n");
  const at = lines.findIndex((l) => linePrefix(l, name) !== undefined);
  const before = at < 0 ? lines : lines.slice(0, at);
  const after = at < 0 ? [] : lines.slice(at + 1).filter((l) => linePrefix(l, name) === undefined);
  const prefix = at < 0 ? "" : linePrefix(lines[at]!, name)!;
  return [...before, `${prefix}${name}=${value}`, ...after].map((l) => `${l}\n`).join("");
}

const envValue = (content: string, name: string) => {
  for (const line of content.split("\n")) {
    const prefix = linePrefix(line, name);
    if (prefix !== undefined) return line.slice(prefix.length + name.length + 1);
  }
  return undefined;
};

const ioCode = (error: unknown) => (error as { code?: string }).code ?? "an unexpected error";
const head = (text: string) => headUtf16(text, 500);

/** Handles one `secret_deliver` and always answers it. Errors name the sink, never the value. */
export async function deliverSecret(frame: SecretDeliver, ctx: SecretsContext): Promise<SecretResult> {
  const fail = (error: string): SecretResult => ({ id: frame.id, error: head(error) });
  if (!ctx.boxKey) return fail("this node takes no secrets: it has no box key");
  const sink = parseSecretSink(frame.sink);
  if (!sink) return fail("the sink does not parse");
  if (sink.machineId !== ctx.machineId) return fail(`the sink is on ${sink.machineId}, not on ${ctx.machineId}`);
  const notSealed = `the value was not sealed to ${ctx.machineId}'s current box key: seal it to the machine's boxPubKey again`;
  if (sink.kind === "order") {
    if (!frame.projectId) return fail(`the workspace named no bot for order ${sink.path}`);
    const name = frame.envName ?? secretEnvName(frame.secretKey);
    if (!name) return fail(`${frame.secretKey} names no valid variable: ask again with --env-name`);
    const plain = ctx.boxKey.open(Buffer.from(frame.sealed, "base64"));
    if (!plain) return fail(notSealed);
    const fingerprint = fingerprintOf(plain);
    try {
      await deliverOrderVar(ctx.home, frame.projectId, sink.path, name, plain, () => ctx.orderDelivered?.(frame.projectId!, sink.path, name));
    } catch (error) {
      return fail((error as Error).message);
    } finally {
      plain.fill(0);
    }
    return { id: frame.id, fingerprint };
  }
  // A project's secure input goes to its browser session (node/browser), never to a file.
  if (sink.kind === "fill") return fail("this node has no browser session for that secure input");
  let name: string | undefined;
  if (sink.kind === "env") {
    name = frame.envName ?? secretEnvName(frame.secretKey);
    if (!name) return fail(`${frame.secretKey} names no valid variable: ask again with --env-name`);
  }
  const plain = ctx.boxKey.open(Buffer.from(frame.sealed, "base64"));
  if (!plain) return fail(notSealed);
  if (plain.length === 0) return fail("the value is empty");
  if (sink.kind === "env" && plain.some((b) => b === 10 || b === 13 || b === 0))
    return fail("an env: sink takes a one-line value; ask with a file: sink for a multi-line secret");
  // Only a value it will write makes the sink's folders.
  const target = confineSink(sink.path, ctx.roots, true);
  if (typeof target !== "string") {
    plain.fill(0);
    return fail(target.refused);
  }
  const fingerprint = fingerprintOf(plain);
  try {
    if (name !== undefined) {
      const existing = existsSync(target) ? readFileSync(target, "utf8") : "";
      writeAtomic(target, envFileWith(existing, name, Buffer.from(plain).toString("utf8")));
    } else writeAtomic(target, plain);
    const index = readIndex(ctx.home);
    index[frame.secretKey] = { kind: sink.kind === "env" ? "env" : "file", path: sink.path, ...(name ? { envName: name } : {}) };
    const sorted = Object.fromEntries(Object.keys(index).sort().map((k) => [k, index[k]]));
    writeAtomic(join(ctx.home, INDEX_FILE), `${JSON.stringify(sorted, null, 2)}\n`);
  } catch (error) {
    return fail(`could not write ${sink.path}: ${ioCode(error)}`);
  } finally {
    plain.fill(0);
  }
  return { id: frame.id, fingerprint };
}

/** Whose approved command reads a secret: its bot and order, which may read that order's variables. */
export type SecretReader = { projectId?: string; orderId?: string; envName?: string };

/** A secret delivered to an `order:` sink, the reader's own order's variable, else its bot's variable of that name (a
 * vault variable, already in the bot's agents' env); else why it can't have it. The order's comes first. */
function orderSecret(secretKey: string, ctx: SecretsContext, reader: SecretReader): string {
  const name = reader.envName ?? secretEnvName(secretKey);
  const { projectId, orderId } = reader;
  if (name && projectId && orderId) {
    const value = orderVar(ctx.home, projectId, orderId, name);
    if (value !== undefined) return value;
  }
  if (name && projectId) {
    const value = projectVar(ctx.home, projectId, name, ctx.boxKey);
    if (value !== undefined) return value;
  }
  const holders = name && projectId ? ordersHolding(ctx.home, projectId, name).filter((o) => o !== orderId) : [];
  if (holders.length > 0) {
    const of = holders.join(", ");
    throw new Error(
      `secret ${secretKey} is order ${of}'s variable ${name} on ${ctx.machineId}, and only that order's approved commands read it: ` +
        `run this command again with workstreamId ${holders[0]} rather than asking for the value again`,
    );
  }
  // The order's own variables, by name only: the lead names the one it meant with the entry's envName.
  const own = projectId && orderId ? orderVarNames(ctx.home, projectId, orderId) : [];
  if (own.length > 0) {
    throw new Error(
      `order ${orderId}'s variables on ${ctx.machineId} hold no ${name ?? secretKey}, only ${own.join(", ")}: ` +
        `if one of them is ${secretKey}, give its secretEnv entry envName set to that name and run the command again`,
    );
  }
  const order = orderId ? ` or to order ${orderId}'s variables` : "";
  throw new Error(
    `secret ${secretKey} was never delivered to ${ctx.machineId}${order}: ask the person for it once with request_secret, ` +
      `to sink order:${ctx.machineId}:<this command's order> or an env: or file: sink on ${ctx.machineId}, then run the command again`,
  );
}

/** A delivered secret's value, read back from its sink, or for `reader` from its order's or its bot's variables;
 * throws why it cannot be read. */
export function readSecret(secretKey: string, ctx: SecretsContext, reader: SecretReader = {}): string {
  let index: Record<string, SinkRecord>;
  try {
    index = readIndex(ctx.home);
  } catch (error) {
    throw new Error(`cannot read the node's secret index: ${ioCode(error)}`);
  }
  const record = index[secretKey];
  if (!record) return orderSecret(secretKey, ctx, reader);
  const target = confineSink(record.path, ctx.roots);
  if (typeof target !== "string") throw new Error(target.refused);
  let content: string;
  try {
    content = readFileSync(target, "utf8");
  } catch (error) {
    throw new Error(`cannot read ${record.path}: ${(error as { code?: string }).code ?? "unexpected error"}`);
  }
  const value = record.kind === "env" ? envValue(content, record.envName ?? "") : content;
  if (!value) throw new Error(`${record.path} no longer holds ${secretKey}`);
  return value;
}

/**
 * The value the hub sent with this one run for `entry` (shared/gated_secret.ts): a bot's Vault variable no file here
 * holds. The command's own order's variable of that name still comes first; then the sent value, opened only when it
 * was sealed for this request, command, folder and entry. It goes to the command's environment and nowhere else.
 */
function sentSecret(frame: GatedRun, entry: SecretEnvEntry, ctx: SecretsContext): string {
  const { projectId, orderId, requestId } = frame;
  const envName = entry.envName ?? "";
  if (envName && projectId && orderId) {
    const own = orderVar(ctx.home, projectId, orderId, envName);
    if (own !== undefined) return own;
  }
  if (!ctx.boxKey) throw new Error("this node takes no secrets: it has no box key");
  const value = requestId ? openForRun((sealed) => ctx.boxKey!.open(sealed), { requestId, argv: frame.argv, cwd: frame.cwd, name: entry.name, envName }, entry.sealed ?? "") : undefined;
  if (!value) throw new Error(`the value sent for ${envName || entry.name} is not for this command on ${ctx.machineId}: ask for a new approval`);
  return value;
}

/** Set for an approved command to its request: it runs as one of the node's own processes. */
export const APPROVED_RUN_ENV = "FLEETD_APPROVED_RUN";

/** Runs one approved command like a `cmd_check`, each `secretEnv` value read from this node's sinks (or its own
 * order's or bot's variables) and injected into its environment, then scrubbed from the output. Always answers. */
export async function runGated(frame: GatedRun, ctx: SecretsContext): Promise<GatedResult> {
  const notRun = (error: string): GatedResult => ({ id: frame.id, exitCode: null, outputTail: "", timedOut: false, error: head(error) });
  const env = scrubbedEnv();
  if (frame.requestId) env[APPROVED_RUN_ENV] = frame.requestId;
  const values: string[] = [];
  for (const entry of frame.secretEnv ?? []) {
    try {
      const reader = { projectId: frame.projectId, orderId: frame.orderId, envName: entry.envName };
      const value = entry.sealed === undefined ? readSecret(entry.secretKey, ctx, reader) : sentSecret(frame, entry, ctx);
      env[entry.name] = value;
      values.push(value);
    } catch (error) {
      // Suggest a new entry for approval, never substitute a value into this command.
      if (frame.projectId && entry.sealed === undefined) {
        for (const envName of [entry.envName, entry.name]) {
          if (!envName || projectVar(ctx.home, frame.projectId, envName, ctx.boxKey) === undefined) continue;
          try {
            if (readIndex(ctx.home)["vault.env"]) {
              return notRun("A local sink takes precedence for vault.env regardless of envName. Do not use that key for this bot's Vault variable.");
            }
          } catch {
            break; // Keep the original refusal if we can't verify the sink.
          }
          if (entry.secretKey === "vault.env" && entry.envName === envName) break;
          const hint = { name: entry.name, secretKey: "vault.env", envName };
          if (frame.orderId && orderVar(ctx.home, frame.projectId, frame.orderId, envName) !== undefined) {
            return notRun(`The order's variable takes precedence. For this bot's Vault, omit workstreamId and use this secretEnv entry ${JSON.stringify(hint)}`);
          }
          return notRun(`Could not read ${entry.secretKey}. To use this bot's Vault variable, replace that secretEnv entry with ${JSON.stringify(hint)}`);
        }
      }
      return notRun((error as Error).message);
    }
  }
  const outcome = await runConfined({ cwd: frame.cwd, argv: frame.argv, timeoutSec: frame.timeoutSec, env, scrub: values }, ctx.roots);
  if (outcome.notRun !== undefined) return notRun(outcome.notRun);
  return { id: frame.id, exitCode: outcome.exitCode, outputTail: outcome.outputTail, timedOut: outcome.timedOut };
}
