// A project's variables (`<node home>/project-env/<project>.json`) and an
// order's (order_env.rs, `<node home>/order-env/<project>/<order>.json` and its `.sh`), added to every claude the node
// starts for them. Written whole and renamed, 0600 in 0700 directories; errors name a variable, never a value.
//
// A project's secret variable is kept sealed to the node's own box key (`sealed`), never as plain text: a broad search
// over the node's home by any tool, an agent's included, printed every bot's secrets from these files (launch sweep,
// security S4). A file from before keeps its plain secrets until it is next read, when they are sealed in place. An
// order's `.sh` stays plain, as a session's shell sources it at each command: its folder, as the project's, carries an
// `.ignore` that ripgrep and the tools built on it (Claude Code's Grep) skip it by.
//
// An order has two scripts (shared/repo_access.ts). `<order>.sh` is a writer's, as before. `<order>.read.sh` is what a
// session that only reads or reviews sources: the same variables, but its `GH_TOKEN` and `FLEETD_GIT_TOKEN` are the
// order's read tokens, kept under names of fleetd's own, and never the writer's. While the order holds no read token
// that script sets none.
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { GIT_TOKEN_ENV, hostOfToken } from "../../shared/git_login.ts";
import { readAs, seenBy } from "../../shared/repo_access.ts";
import { NO_XDG } from "../agent_home.ts";
import { mkdirPrivate } from "../config.ts";
import { loadOrCreateBoxKey, type NodeBoxKey } from "../identity.ts";
import { ENV_TOTAL_MAX_BYTES, ENV_VALUE_MAX_BYTES, PROJECT_ENV_MAX, envNameReserved, fingerprintOf, shellQuote, inOrder, writeAtomic, writeChanged, writeSynced } from "./files.ts";

export type Vars = [name: string, value: string][];
const PROJECT_DIR = "project-env";
const ORDER_DIR = "order-env";

/** A variable as kept: a plain one's `value`; a secret's `sealed` to the node's box key (base64), or, in a file from
 * before sealing, its plain `value`. */
type Kept = { value?: string; sealed?: string; secret?: boolean };
type ProjectFile = { vars: Record<string, Kept> };
/** A project's variables once read: every value plain, in memory only. */
type Opened = { vars: Record<string, { value: string; secret?: boolean }> };
type OrderFile = { vars: Record<string, string> };

const why = (error: unknown) => (error as { code?: string }).code ?? String(error);
const projectFile = (home: string, projectId: string) => join(home, PROJECT_DIR, `${projectId}.json`);
/** What makes ripgrep, and the search tools built on it, pass a folder by. */
const IGNORE = "# fleetd: bots' variables; searches skip them.\n*\n";

function readJson<T>(path: string, empty: T): T {
  if (!existsSync(path)) return empty;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    throw new Error("the file does not parse");
  }
}

/** The node's box key, which seals its secret variables at rest: one read per home. */
const keys = new Map<string, NodeBoxKey>();
const keyOf = (home: string, given?: NodeBoxKey): NodeBoxKey => {
  if (given) return given;
  let key = keys.get(home);
  if (!key) keys.set(home, (key = loadOrCreateBoxKey(home)));
  return key;
};

/** A private folder of variables, with its `.ignore`. */
function privateDir(dir: string): void {
  mkdirPrivate(dir);
  const ignore = join(dir, ".ignore");
  if (!existsSync(ignore)) writeFileSync(ignore, IGNORE, { mode: 0o600 });
}

/**
 * The project's variables with every value plain, its sealed secrets opened. A file whose secrets are still plain
 * (from before sealing) is written again sealed. Throws when it doesn't parse or a secret can't be opened.
 */
function readProject(home: string, projectId: string, box?: NodeBoxKey): Opened {
  const kept = readJson<ProjectFile>(projectFile(home, projectId), { vars: {} });
  const out: Opened = { vars: {} };
  let plainSecrets = false;
  for (const [name, e] of Object.entries(kept.vars ?? {})) {
    if (e.sealed !== undefined) {
      const opened = keyOf(home, box).open(Buffer.from(e.sealed, "base64"));
      if (!opened) throw new Error(`${name} isn't sealed to this machine's box key`);
      out.vars[name] = { value: new TextDecoder().decode(opened), secret: true };
      opened.fill(0);
    } else {
      out.vars[name] = { value: e.value ?? "", secret: e.secret === true };
      if (e.secret === true) plainSecrets = true;
    }
  }
  if (plainSecrets) {
    try {
      writeProject(home, projectId, out, box);
    } catch (error) {
      console.warn(`a bot's secret variables were not sealed at rest (${PROJECT_DIR}/${projectId}.json): ${(error as Error).message}`);
    }
  }
  return out;
}

/** The project's variables, each with its value and whether it is a secret, sorted by name; none when unreadable. */
export function projectEntries(home: string, projectId: string): { name: string; value: string; secret: boolean }[] {
  try {
    const file = readProject(home, projectId);
    return Object.keys(file.vars)
      .sort()
      .map((name) => ({ name, value: file.vars[name]!.value, secret: file.vars[name]!.secret === true }));
  } catch {
    return [];
  }
}

/** The project's variables, sorted by name as the Rust BTreeMap keeps them; none when its file can't be read. */
export function projectVars(home: string, projectId: string): Vars {
  return projectEntries(home, projectId).map((e) => [e.name, e.value]);
}

/** The project's variable `name` (a bot's vault variable, in every one of its agents' env), for one of its approved
 * commands; undefined when it holds none or its file can't be read. */
export function projectVar(home: string, projectId: string, name: string, box?: NodeBoxKey): string | undefined {
  if (!plain(projectId)) return undefined;
  try {
    const value = readProject(home, projectId, box).vars[name]?.value;
    return value !== undefined && value !== "" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The project's variables as held, value and kind, for resealing them elsewhere (actions/bot_reseal.ts). Unlike
 * projectEntries it throws, naming the file, when the file can't be read or a secret can't be opened. */
export function heldProjectVars(home: string, projectId: string, box?: NodeBoxKey): Map<string, { value: string; secret: boolean }> {
  if (!plain(projectId)) throw new Error(`bot id ${projectId} has characters a path can't hold`);
  let file: Opened;
  try {
    file = readProject(home, projectId, box);
  } catch (error) {
    throw new Error(`cannot read ${PROJECT_DIR}/${projectId}.json: ${(error as Error).message}`);
  }
  return new Map(Object.entries(file.vars).map(([name, e]) => [name, { value: e.value, secret: e.secret === true }]));
}

/** The project's secret variables' values, for masking. */
export function projectSecrets(home: string, projectId: string): string[] {
  return projectEntries(home, projectId)
    .filter((e) => e.secret)
    .map((e) => e.value);
}

export type EnvVarSet = { name: string; value?: string; sealed?: string; kind?: string };

/** One `project_env`: every change or none. The fingerprint of each secret it saved. */
export function applyProjectEnv(
  home: string,
  projectId: string,
  set: EnvVarSet[],
  remove: string[],
  boxKey?: NodeBoxKey,
): { name: string; fingerprint: string }[] {
  const shown = `${PROJECT_DIR}/${projectId}.json`;
  let file: Opened;
  try {
    file = readProject(home, projectId, boxKey);
  } catch (error) {
    throw new Error(`cannot read ${shown}: ${(error as Error).message}`);
  }
  const saved: { name: string; fingerprint: string }[] = [];
  for (const name of remove) delete file.vars[name];
  for (const change of set) {
    const name = change.name;
    if (envNameReserved(name)) throw new Error(`${name} is reserved for fleetd itself: a bot can't set it`);
    if (change.sealed === undefined) {
      file.vars[name] = { value: change.value ?? "", secret: false };
      continue;
    }
    if (!boxKey) throw new Error("this node takes no secrets: it has no box key");
    const plain = boxKey.open(Buffer.from(change.sealed, "base64"));
    if (!plain) throw new Error(`${name} was not sealed to this machine's current box key: seal it to its boxPubKey again`);
    if (plain.length === 0) throw new Error(`${name}'s value is empty`);
    if (plain.length > ENV_VALUE_MAX_BYTES) throw new Error(`${name}'s value is over 64 KiB`);
    if (plain.includes(0)) throw new Error(`${name}'s value holds a NUL character`);
    let value: string;
    try {
      value = new TextDecoder("utf-8", { fatal: true }).decode(plain);
    } catch {
      throw new Error(`${name}'s value is not UTF-8 text`);
    }
    saved.push({ name, fingerprint: fingerprintOf(plain) });
    file.vars[name] = { value, secret: true };
  }
  const names = Object.keys(file.vars).length;
  if (names > PROJECT_ENV_MAX) throw new Error(`a bot takes at most ${PROJECT_ENV_MAX} variables; this would make ${names}`);
  const total = Object.values(file.vars).reduce((n, e) => n + Buffer.byteLength(e.value), 0);
  if (total > ENV_TOTAL_MAX_BYTES)
    throw new Error(`A bot's variables take at most 512 KiB together; these would take ${Math.ceil(total / 1024)} KiB.`);
  writeProject(home, projectId, file, boxKey);
  return saved;
}

/** Writes the project's variables, each secret sealed to the node's box key. */
function writeProject(home: string, projectId: string, file: Opened, box?: NodeBoxKey): void {
  const shown = `${PROJECT_DIR}/${projectId}.json`;
  try {
    privateDir(join(home, PROJECT_DIR));
    const keep = ({ value, secret }: { value: string; secret?: boolean }): Kept =>
      secret === true ? { sealed: Buffer.from(keyOf(home, box).seal(Buffer.from(value, "utf8"))).toString("base64"), secret: true } : { value, secret: false };
    const sorted: ProjectFile = { vars: Object.fromEntries(Object.keys(file.vars).sort().map((k) => [k, keep(file.vars[k]!)])) };
    writeAtomic(projectFile(home, projectId), JSON.stringify(sorted));
  } catch (error) {
    throw new Error(`cannot write ${shown}: ${why(error)}`);
  }
}

/** `project_env_copy`: `from`'s variables into `to`'s, replacing any of the same name. */
export function copyProjectEnv(home: string, from: string, to: string): void {
  const source = readProject(home, from);
  const target = readProject(home, to);
  Object.assign(target.vars, source.vars);
  writeProject(home, to, target);
}

export function forgetProjectEnv(home: string, projectId: string): void {
  rmSync(projectFile(home, projectId), { force: true });
  if (plain(projectId)) rmSync(join(home, ORDER_DIR, projectId), { recursive: true, force: true });
}

/** The mark that the project's variables changed and its stopped sessions' files may still hold the old ones: set
 * before the change, gone once every file is written, so a node that stops in between finishes it at its next start. */
const STALE = ".stale";
const staleFile = (home: string, projectId: string) => join(home, PROJECT_DIR, `${projectId}${STALE}`);

export function markEnvStale(home: string, projectId: string): void {
  privateDir(join(home, PROJECT_DIR));
  writeAtomic(staleFile(home, projectId), "");
}

export function clearEnvStale(home: string, projectId: string): void {
  rmSync(staleFile(home, projectId), { force: true });
}

export function staleEnvProjects(home: string): string[] {
  const dir = join(home, PROJECT_DIR);
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(STALE)).map((name) => name.slice(0, -STALE.length)) : [];
}

const plain = (id: string) => /^[A-Za-z0-9_-]+$/.test(id);
const orderFile = (home: string, projectId: string, orderId: string) =>
  plain(projectId) && plain(orderId) ? join(home, ORDER_DIR, projectId, `${orderId}.json`) : undefined;
export const exportable = (name: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !envNameReserved(name) && name !== "OP_SERVICE_ACCOUNT_TOKEN";
/** A name an order's variable may have: any a bot's may, fleetd's own `FLEETD_GIT_TOKEN`, the order's token for
 * its repo's host (shared/git_login.ts), which only the workspace hands over and only as a token of such a host, and
 * the names its read tokens are kept under (shared/repo_access.ts), which no session is given as they are. */
const orderNameReserved = (name: string) => envNameReserved(name) && name !== GIT_TOKEN_ENV && readAs(name) === undefined;
const orderExportable = (name: string) => exportable(name) || name === GIT_TOKEN_ENV;

const READ_SCRIPT = ".read.sh";
const scriptOf = (path: string, read: boolean) => path.replace(/\.json$/, read ? READ_SCRIPT : ".sh");

/** Harness auth and gateway variables cleared before a session's shell exports the bot's own variables, so shell
 * commands never inherit the workspace's model login or proxy while still letting a bot set any of them itself. */
export const HARNESS_AUTH_VARS = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "GEMINI_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "AGY_ADC_AUTH",
  "GEMINI_HOME",
  "XAI_API_KEY",
  "GROK_XAI_API_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "FLEETD_CODEX_API_KEY",
] as const;

/** The sibling 0600 script holding a session's bot variable exports, sourced by path from `env.sh`. */
export const sessionVarsPath = (scriptPath: string) => (scriptPath.endsWith(".sh") ? scriptPath.replace(/\.sh$/, "-vars.sh") : `${scriptPath}.vars`);

/** Export lines for `botVars`, written to `sessionVarsPath(scriptPath)` (0600) so `CLAUDE_ENV_FILE` never holds values. */
export function sessionVarsScript(botVars: Vars, secretNames?: ReadonlySet<string>): string {
  let out = "";
  for (const [name, value] of botVars) {
    if (!exportable(name)) continue;
    out += `export ${name}=${shellQuote(value)}${secretNames?.has(name) ? " # fleetd:secret" : ""}\n`;
  }
  return out;
}

/**
 * Shell script sourced before each command of a session (`CLAUDE_ENV_FILE` for Claude Code, `BASH_ENV` for
 * Antigravity and host monitors): clears fleetd's own `BASH_ENV` so nested bash commands don't re-source it,
 * prepends a legacy own-home setup if any, unsets harness auth/gateway variables inherited from the harness process,
 * and sources the session's bot-variables file and order script by path so no variable value ever sits in
 * `CLAUDE_ENV_FILE` (which Claude Code inlines into `bash -c` argv). A session with a home of its own, an agent's or
 * a project's kept one, ends with no XDG folder variable, with the same guard as `ownHome`: one a bot's or an order's
 * variable or the machine's file names is not kept, so a data folder is the one in that home (../agent_home.ts).
 */
export function sessionEnvScript(scriptPath: string, varsPath?: string, orderScript?: string, ownHome?: string): string {
  let out = `[ "\${BASH_ENV:-}" != ${shellQuote(scriptPath)} ] || unset BASH_ENV\n`;
  if (ownHome) out += `if [ -z "\${_FLEETD_SKIP_OWN_HOME:-}" ]; then\n${ownHome}fi\n`;
  out += `unset ${HARNESS_AUTH_VARS.join(" ")}\n`;
  if (varsPath) {
    const at = shellQuote(varsPath);
    out += `if [ -r ${at} ]; then . ${at}; fi\n`;
  }
  if (orderScript) out += orderScript;
  if (ownHome) out += `if [ -z "\${_FLEETD_SKIP_OWN_HOME:-}" ]; then\nunset ${NO_XDG.join(" ")}\nfi\n`;
  return out;
}

/** Writes a session's `env.sh` (`CLAUDE_ENV_FILE` / `BASH_ENV`) and its sourced 0600 `env-vars.sh` atomically. */
export async function writeSessionEnv(scriptPath: string, botVars: Vars, orderScript?: string, ownHome?: string, secretNames?: ReadonlySet<string>): Promise<void> {
  const varsPath = sessionVarsPath(scriptPath);
  await writeChanged(varsPath, sessionVarsScript(botVars, secretNames));
  await writeChanged(scriptPath, sessionEnvScript(scriptPath, varsPath, orderScript, ownHome));
}

function orderScript(order: OrderFile, read: boolean): string {
  const vars = seenBy(order.vars, read);
  return Object.keys(vars)
    .sort()
    .filter(orderExportable)
    .map((n) => `export ${n}=${shellQuote(vars[n]!)}\n`)
    .join("");
}

async function writeOrder(path: string, order: OrderFile, shown: string, kept?: () => void): Promise<void> {
  try {
    await writeSynced(path, JSON.stringify(order));
  } catch (error) {
    throw new Error(`cannot write ${shown}: ${why(error)}`);
  }
  kept?.();
  for (const read of [false, true]) {
    try {
      await writeSynced(scriptOf(path, read), orderScript(order, read));
    } catch (error) {
      throw new Error(`cannot write ${shown.replace(".json", read ? READ_SCRIPT : ".sh")}: ${why(error)}`);
    }
  }
}

/** An `order:` sink: one variable for the order's agents on this machine. `kept` is called once it is kept and before
 * any agent can read it: what they say is masked of it from then on. */
export async function deliverOrderVar(home: string, projectId: string, orderId: string, name: string, value: Uint8Array, kept?: () => void): Promise<void> {
  const path = orderFile(home, projectId, orderId);
  if (!path) throw new Error(`${projectId}/${orderId} names no order`);
  if (orderNameReserved(name)) throw new Error(`${name} is reserved for fleetd itself: an order can't set it`);
  if (value.length === 0) throw new Error(`${name}'s value is empty`);
  if (value.length > ENV_VALUE_MAX_BYTES) throw new Error(`${name}'s value is over 64 KiB`);
  if (value.includes(0)) throw new Error(`${name}'s value holds a NUL character`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    throw new Error(`${name}'s value is not UTF-8 text`);
  }
  if ((readAs(name) ?? name) === GIT_TOKEN_ENV && hostOfToken(text) === undefined) throw new Error(`${name} takes only a GitCafe or Origin installation token`);
  const shown = `${ORDER_DIR}/${projectId}/${orderId}.json`;
  // Read, changed and written one at a time.
  await inOrder(`${path} vars`, async () => {
    let order: OrderFile;
    try {
      order = readJson<OrderFile>(path, { vars: {} });
    } catch (error) {
      throw new Error(`cannot read ${shown}: ${(error as Error).message}`);
    }
    order.vars[name] = text;
    const project = projectVars(home, projectId);
    const names = new Set([...project.map(([n]) => n), ...Object.keys(order.vars)]).size;
    if (names > PROJECT_ENV_MAX)
      throw new Error(`an order's agents take at most ${PROJECT_ENV_MAX} variables with the bot's; this would make ${names}`);
    const total =
      project.filter(([n]) => !(n in order.vars)).reduce((s, [, v]) => s + Buffer.byteLength(v), 0) +
      Object.values(order.vars).reduce((s, v) => s + Buffer.byteLength(v), 0);
    if (total > ENV_TOTAL_MAX_BYTES)
      throw new Error(
        `An order's agents take at most 512 KiB of variables together with the bot's; these would take ${Math.ceil(total / 1024)} KiB.`,
      );
    try {
      privateDir(join(home, ORDER_DIR));
      await mkdir(join(home, ORDER_DIR, projectId), { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new Error(`cannot make ${ORDER_DIR}: ${why(error)}`);
    }
    await writeOrder(path, order, shown, kept);
  });
}

/**
 * The order's variables for a claude the node starts now, and a digest of them (a change restarts its sessions).
 * `read`: as a session that only reads or reviews gets them (`seenBy`).
 */
export function orderVarsForSpawn(home: string, projectId: string, orderId: string, read = false): { vars: Vars; digest?: string } {
  const path = orderFile(home, projectId, orderId);
  if (!path || !existsSync(path)) return { vars: [] };
  try {
    const bytes = readFileSync(path);
    const seen = seenBy((JSON.parse(bytes.toString("utf8")) as OrderFile).vars, read);
    const vars: Vars = Object.keys(seen)
      .sort()
      .filter((n) => !orderNameReserved(n))
      .map((n) => [n, seen[n]!]);
    if (vars.length === 0) return { vars: [] };
    return { vars, digest: createHash("sha256").update(bytes).digest("hex").slice(0, 16) };
  } catch {
    return { vars: [] };
  }
}

/** Every value the order holds on this machine, its tokens of both kinds: what its sessions' output is masked of. */
export function orderValues(home: string, projectId: string, orderId: string): Vars {
  const path = orderFile(home, projectId, orderId);
  if (!path) return [];
  try {
    return Object.entries(readJson<OrderFile>(path, { vars: {} }).vars).sort(([a], [b]) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/** The order's variable `name`, as kept; undefined when it holds none. */
export function orderVar(home: string, projectId: string, orderId: string, name: string): string | undefined {
  const path = orderFile(home, projectId, orderId);
  if (!path) return undefined;
  try {
    const value = readJson<OrderFile>(path, { vars: {} }).vars[name];
    return typeof value === "string" && value !== "" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The order's variables' names on this machine, sorted; none when its file can't be read. */
export function orderVarNames(home: string, projectId: string, orderId: string): string[] {
  const path = orderFile(home, projectId, orderId);
  if (!path) return [];
  try {
    return Object.keys(readJson<OrderFile>(path, { vars: {} }).vars).sort();
  } catch {
    return [];
  }
}

/** The project's orders on this machine whose variables name `name`; read for their names only. */
export function ordersHolding(home: string, projectId: string, name: string): string[] {
  if (!plain(projectId)) return [];
  const dir = join(home, ORDER_DIR, projectId);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
  return files
    .map((f) => f.slice(0, -5))
    .filter((orderId) => orderVar(home, projectId, orderId, name) !== undefined)
    .sort();
}

/**
 * The order's script: its variables as `export` lines, rewritten whenever one changes. `<order>.sh`, or, for a session
 * that only reads or reviews (`read`), `<order>.read.sh`.
 */
export function orderScriptPath(home: string, projectId: string, orderId: string, read = false): string | undefined {
  const path = orderFile(home, projectId, orderId);
  if (!path) return undefined;
  const script = scriptOf(path, read);
  // An order's file from before it had a read script gets one at its first use.
  if (read && existsSync(path) && !existsSync(script)) {
    try {
      writeAtomic(script, orderScript(readJson<OrderFile>(path, { vars: {} }), read));
    } catch {}
  }
  return script;
}

/** A session of the order's `CLAUDE_ENV_FILE`: one line that sources the order's script as it is at each command. */
export function orderEnvFile(home: string, projectId: string, orderId: string, read = false): string | undefined {
  const path = orderScriptPath(home, projectId, orderId, read);
  if (!path) return undefined;
  const at = shellQuote(path);
  return `if [ -r ${at} ]; then . ${at}; fi\n`;
}

/** `order_env_drop`: the order's variables, or only `name` while its value is still `fingerprint`'s. */
export async function forgetOrderVars(home: string, projectId: string, orderId: string, name?: string, fingerprint?: string): Promise<void> {
  const path = orderFile(home, projectId, orderId);
  if (!path) return;
  const shown = `${ORDER_DIR}/${projectId}/${orderId}.json`;
  await inOrder(`${path} vars`, async () => {
    const removeAll = async () => {
      for (const f of [scriptOf(path, false), scriptOf(path, true), path]) await rm(f, { force: true });
    };
    if (name === undefined) return removeAll();
    let order: OrderFile;
    try {
      order = readJson<OrderFile>(path, { vars: {} });
    } catch (error) {
      throw new Error(`cannot read ${shown}: ${(error as Error).message}`);
    }
    const value = order.vars[name];
    if (value === undefined || (fingerprint !== undefined && fingerprintOf(value) !== fingerprint)) return;
    delete order.vars[name];
    if (Object.keys(order.vars).length === 0) return removeAll();
    await writeOrder(path, order, shown);
  });
}
