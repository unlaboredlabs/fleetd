// What the tests stand on: a database of their own in a throwaway Postgres (TEST_DATABASE_URL, a superuser's URL),
// migrated as that superuser and used as fleetd_service, the way a host does it. With TEST_PGBOUNCER (the path of
// a pgbouncer binary, as in CI) the service's pooled URL goes through a real PgBouncer in transaction mode with
// two server connections, so anything kept on a session fails here before it fails in production.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ReservedSQL, SQL, type Subprocess } from "bun";
import type { Role } from "fleetd/contracts";
import type { Config } from "../src/config.ts";
import { area as decisions } from "../src/decisions/area.ts";
import { FRAME_MIGRATIONS } from "../src/frame_migrations.ts";
import { type Instance, type Options as FrameOptions, start } from "../src/instance.ts";
import { newKey } from "../src/keys/index.ts";
import { migrate, SERVICE_ROLE } from "../src/migrate.ts";
import { SHARED_START } from "../src/shared_start.ts";
import { MasterKey } from "../src/vault/master_key.ts";
import { testEnv } from "./env.ts";

export const BASE_DOMAIN = "fleetd.test";

/** The engine's areas, and what an empty database gets for them: the start file, then what was added since. */
export const AREAS = [decisions];
export const MIGRATIONS = [SHARED_START, ...[...FRAME_MIGRATIONS, ...AREAS.flatMap((area) => area.migrations ?? [])].sort((a, b) => (a.name < b.name ? -1 : 1))];

/**
 * How many teams are on the server beside those a test makes: ENGINE_TEAMS=1 leaves it with its own, as self-hosted
 * fleetd is, and 2 (the default) puts a neighbour in every test's database. CI runs the tests both ways.
 */
const WITH_NEIGHBOUR = (process.env.ENGINE_TEAMS ?? "2") !== "1";

export type TestDb = {
  /** The superuser: writes fixtures past row security and looks at what the service left. */
  admin: SQL;
  adminUrl: string;
  /** As the service, through the pooler when there is one. */
  pooledUrl: string;
  /** As the service, to Postgres itself. */
  directUrl: string;
  drop(): Promise<void>;
};

function superuserUrl(): URL {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is not set: a throwaway Postgres's superuser URL (engine/README.md)");
  return new URL(url);
}

export async function freePort(): Promise<number> {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

/**
 * Ends the daemon `pid` once this process is gone, whether it stopped it or was killed: a watcher of its own, detached
 * as the daemon is, so the kill of a timed-out test's children doesn't reach it, waits for this process's pid to go
 * and then stops the daemon, only if that pid's command line still names `marker` (the daemon's own config, in a
 * folder this run made), and removes that folder. It never stops a daemon while this process lives, and never one
 * by its name.
 */
export function endsWithMe(pid: number, marker: string): void {
  const watch = [
    'parent=$1; daemon=$2; marker=$3',
    'while kill -0 "$parent" 2>/dev/null; do sleep 0.5; done',
    'case "$(ps -o args= -p "$daemon" 2>/dev/null)" in *"$marker"*) kill "$daemon"; rm -rf "$(dirname "$marker")";; esac',
  ].join("\n");
  const started = Bun.spawnSync(["sh", "-c", `(${watch}) </dev/null >/dev/null 2>&1 &`, "watch", String(process.pid), String(pid), marker], { env: testEnv() });
  if (started.exitCode !== 0) throw new Error("the pooler's watcher didn't start");
}

async function pooler(binary: string, postgres: URL, password: string): Promise<{ port: number; stop(): Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-engine-pooler-"));
  const port = await freePort();
  writeFileSync(join(dir, "users.txt"), `"${SERVICE_ROLE}" "${password}"\n`);
  chmodSync(join(dir, "users.txt"), 0o600);
  writeFileSync(
    join(dir, "pgbouncer.ini"),
    [
      "[databases]",
      `* = host=${postgres.hostname} port=${postgres.port || 5432}`,
      "[pgbouncer]",
      "listen_addr = 127.0.0.1",
      `listen_port = ${port}`,
      "unix_socket_dir =",
      "auth_type = scram-sha-256",
      `auth_file = ${join(dir, "users.txt")}`,
      "pool_mode = transaction",
      "default_pool_size = 2",
      "max_client_conn = 200",
      "max_prepared_statements = 200",
      `pidfile = ${join(dir, "pgbouncer.pid")}`,
      `logfile = ${join(dir, "pgbouncer.log")}`,
      "",
    ].join("\n"),
  );
  // Started as a daemon (-d): bun test kills every child process still running when a test times out, and the
  // pooler is the whole file's, not the test's. As a daemon it is no child of this process, and a test that times
  // out leaves it to the tests after it. It is stopped by its pid, and ends with this process if this process ends
  // without stopping it (`endsWithMe`).
  const starter: Subprocess = Bun.spawn([binary, "-d", join(dir, "pgbouncer.ini")], { env: testEnv(), stdout: "ignore", stderr: "ignore" });
  if ((await starter.exited) !== 0) throw new Error("pgbouncer didn't start");
  // The daemon writes its pid once it has left the process that started it.
  let pid = 0;
  for (let i = 0; pid === 0; i++) {
    if (i === 100) throw new Error("pgbouncer didn't start");
    pid = existsSync(join(dir, "pgbouncer.pid")) ? Number(readFileSync(join(dir, "pgbouncer.pid"), "utf8").trim()) || 0 : 0;
    if (pid === 0) await Bun.sleep(50);
  }
  endsWithMe(pid, join(dir, "pgbouncer.ini"));
  const running = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; ; i++) {
    const up = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } }).then(
      (socket) => (socket.end(), true),
      () => false,
    );
    if (up) break;
    if (i === 100 || !running()) throw new Error("pgbouncer didn't start");
    await Bun.sleep(50);
  }
  return {
    port,
    async stop() {
      if (running()) process.kill(pid, "SIGTERM");
      for (let i = 0; i < 100 && running(); i++) await Bun.sleep(20);
      if (running()) process.kill(pid, "SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Held while a test process makes its database: what that touches is the cluster's, shared by every process on it. */
const DATABASES_LOCK = "fleetd engine test databases";

/**
 * The migrated database each test file's own is cloned from, made once per set of migrations in the cluster by the
 * first file that needs it: a clone takes tens of milliseconds where migrating a fresh database takes some 200 (sixty
 * migrations, several times that on a loaded machine), and every test file makes one. It allows no connection, as a
 * template must have none to be cloned. One of another set (another checkout's, an older commit's), or one a process
 * died while migrating, is dropped then. Called under DATABASES_LOCK.
 */
async function template(db: ReservedSQL, root: URL, serviceUrl: string): Promise<string> {
  const name = `fleetd_template_${createHash("sha256").update(JSON.stringify(MIGRATIONS)).digest("hex").slice(0, 16)}`;
  if ((await db`select 1 from pg_database where datname = ${name} and datistemplate`).length > 0) return name;
  for (const { datname } of await db<{ datname: string }[]>`select datname from pg_database where starts_with(datname, 'fleetd_template_')`) {
    await db.unsafe(`ALTER DATABASE ${datname} IS_TEMPLATE false`);
    await db.unsafe(`DROP DATABASE ${datname} WITH (FORCE)`);
  }
  await db.unsafe(`CREATE DATABASE ${name}`);
  const url = new URL(root.href);
  url.pathname = `/${name}`;
  await migrate(url.href, serviceUrl, MIGRATIONS);
  await db.unsafe(`ALTER DATABASE ${name} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`);
  return name;
}

/**
 * `work` under the cluster's lock for test databases (DATABASES_LOCK), held on `on`'s connection to the cluster's own
 * database: an advisory lock is a database's, so every holder takes it there. Whatever sets the service role's
 * password, which is the cluster's, one for every test file's database, takes it too (a `migrate` CLI given
 * DATABASE_URL, test/start.test.ts), or two at once fail with "tuple concurrently updated".
 */
export async function underDatabasesLock<T>(on: SQL, work: (lock: ReservedSQL) => Promise<T>): Promise<T> {
  const lock = await on.reserve();
  try {
    await lock`select pg_advisory_lock(hashtext(${DATABASES_LOCK}))`;
    try {
      return await work(lock);
    } finally {
      await lock`select pg_advisory_unlock(hashtext(${DATABASES_LOCK}))`;
    }
  } finally {
    lock.release();
  }
}

export async function database(): Promise<TestDb> {
  const root = superuserUrl();
  const name = `fleetd_test_${randomBytes(6).toString("hex")}`;
  const maintenance = new SQL({ url: root.href, max: 1 });
  const admin = new URL(root.href);
  admin.pathname = `/${name}`;
  // The role is the cluster's, shared by every test file's database: one password for all of them.
  const password = createHash("sha256").update(`service ${root.href}`).digest("hex").slice(0, 32);
  const direct = new URL(admin.href);
  direct.username = SERVICE_ROLE;
  direct.password = password;
  // Under the cluster's lock: CREATE DATABASE refuses a template another session is in (its making), and two
  // processes setting the role's password at once fail with "tuple concurrently updated".
  await underDatabasesLock(maintenance, async (lock) => {
    await lock.unsafe(`CREATE DATABASE ${name} TEMPLATE ${await template(lock, root, direct.href)}`);
    // On a clone this applies nothing, and sets the role's password.
    await migrate(admin.href, direct.href, MIGRATIONS);
  });
  const binary = process.env.TEST_PGBOUNCER;
  const pool = binary ? await pooler(binary, root, password) : undefined;
  const pooled = new URL(direct.href);
  if (pool) [pooled.hostname, pooled.port] = ["127.0.0.1", String(pool.port)];
  const sql = new SQL({ url: admin.href, max: 2 });
  const db = { admin: sql, adminUrl: admin.href, pooledUrl: pooled.href, directUrl: direct.href, drop: async () => {} };
  const untouched = WITH_NEIGHBOUR ? await neighbour(db) : undefined;
  return {
    ...db,
    async drop() {
      const wrong = await untouched?.();
      await sql.close();
      await pool?.stop();
      await maintenance.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
      await maintenance.close();
      if (wrong) throw new Error(wrong);
    },
  };
}

/**
 * A second team in `db` with what the tests' own have under the same names and numbers: a bot `p1` on `m1`, an open
 * order W1, and decisions on the keys the tests write. Whatever forgets whose row it reads meets these.
 * What it answers is asked at the end: the first table in which a row of the neighbour's was changed, added or lost.
 */
async function neighbour(db: TestDb): Promise<() => Promise<string | undefined>> {
  const id = await team(db, "neighbour");
  await key(db, id, "agent", { role: "admin" });
  const { projectRef } = await project(db, id, "m1", "p1", "The neighbour's order");
  await asTeam(db, id, async (tx) => {
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, data) values (1, 'm1', 'p1', 'W1', 'done', ${{ title: "the neighbour's" }}::jsonb)`;
    for (const [name, value] of [["deploy.window", "Deploys go out any weekday, the neighbour's"], ["race.winner", "racer next door"]]) {
      const decision = { key: name, scope: { kind: "global" }, value, state: "active", source: "lead", by: `lead:${projectRef.machineId}/${projectRef.projectId}`, at: SEEDED_AT };
      await tx`insert into decisions (key, scope_kind, scope_id, state, source, at_ms, data) values (${name}, 'global', '', 'active', 'lead', ${Date.parse(SEEDED_AT)}, ${decision}::jsonb)`;
    }
  });
  const tables = await db.admin<{ name: string }[]>`
    select c.relname as name from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attname = 'team_id'
    where c.relkind = 'r' and c.relnamespace = 'public'::regnamespace order by 1`;
  const rows = async () => {
    const each = tables.map(({ name }) => `select '${name}' as name, coalesce(string_agg(t::text, E'\\n' order by t::text), '') as rows from "${name}" t where team_id = '${id}'`);
    return new Map((await db.admin.unsafe<{ name: string; rows: string }[]>(each.join(" union all "))).map((row) => [row.name, row.rows]));
  };
  const before = await rows();
  return async () => {
    const now = await rows();
    const changed = tables.find(({ name }) => now.get(name) !== before.get(name));
    return changed && `the neighbour's rows in ${changed.name} changed: ${JSON.stringify(now.get(changed.name))}, was ${JSON.stringify(before.get(changed.name))}`;
  };
}

export async function team(db: TestDb, name: string): Promise<string> {
  const [row] = await db.admin<{ team_id: string }[]>`insert into teams (name) values (${name}) returning team_id`;
  return (row as { team_id: string }).team_id;
}

/**
 * A key of the team, as the hub stores one: its SHA-256. With `role` it holds that role on `machines` (every
 * machine when not given); `human` makes it a device, of `person` when given.
 */
export async function key(db: TestDb, teamId: string, name = "test", allowed: { role?: Role; machines?: string[]; human?: boolean; person?: string } = {}): Promise<string> {
  const secret = newKey();
  const hash = createHash("sha256").update(secret).digest("hex");
  const grants = allowed.role ? [{ role: allowed.role, machines: allowed.machines ?? "*" }] : [];
  await db.admin`insert into agent_keys (team_id, key_id, hash, prefix, name, grants, created_ms, kind, person_id)
    values (${teamId}, ${`K-${name}-${randomBytes(3).toString("hex")}`}, ${hash}, ${secret.slice(0, 10)}, ${name}, ${JSON.stringify(grants)}, 0, ${allowed.human ? "human" : "agent"}, ${allowed.human ? (allowed.person ?? null) : null})`;
  return secret;
}

/** When a seeded order was opened: a fixed time, never today's. */
const SEEDED_AT = "2031-01-01T00:00:00.000Z";

/** A project of the team and an open order in it, as the hub's rows have them: what a decision or a task hangs on. */
export async function project(db: TestDb, teamId: string, machineId: string, projectId: string, title = "An order"): Promise<{ projectRef: { machineId: string; projectId: string }; workstreamId: string }> {
  const projectRef = { machineId, projectId };
  return await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    // The row's data is a whole ProjectSummary, as the hub keeps it: the app's snapshot sends it as it is.
    const summary = { machineId, projectId, title: projectId, workspaceRoot: `/work/${projectId}`, threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: new Date(0).toISOString() };
    await tx`insert into projects (machine_id, project_id, search, last_activity_at, data) values (${machineId}, ${projectId}, ${projectId}, ${summary.lastActivityAt}, ${summary}::jsonb)
      on conflict do nothing`;
    const [row] = await tx<{ n: string }[]>`insert into workstreams (machine_id, project_id, state, data) values (${machineId}, ${projectId}, 'open', '{}') returning n`;
    const workstreamId = `W${row?.n}`;
    const at = SEEDED_AT;
    const workstream = { workstreamId, projectRef, title, source: { text: title, channel: "lead", by: `lead:${machineId}/${projectId}`, at }, state: "open", createdAt: at, updatedAt: at };
    await tx`update workstreams set data = ${workstream}::jsonb where team_id = ${teamId} and n = ${row?.n ?? null}`;
    return { projectRef, workstreamId };
  });
}

/**
 * A tool caller on `/mcp` of the team named `teamName`, as an agent's client is: initialized once, then each request
 * to the next of `ports` in turn, so with two instances what one wrote is read on the other. `domain` is the
 * instances' base domain when a test gives them another.
 */
export async function mcpClient(ports: number[], teamName: string, secret: string, domain = BASE_DOMAIN) {
  let turn = 0;
  const headers: Record<string, string> = { Host: `${teamName}.${domain}`, Authorization: `Bearer ${secret}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
  const post = (body: unknown, extra: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${ports[turn++ % ports.length]}/mcp`, { method: "POST", headers: { ...headers, ...extra }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const opened = await post({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
  const session = { "mcp-session-id": opened.headers.get("mcp-session-id") ?? "" };
  let id = 0;
  const rpc = async (method: string, params?: unknown) => (await (await post({ jsonrpc: "2.0", id: ++id, method, ...(params === undefined ? {} : { params }) }, session)).json()) as { result?: never; error?: { code: number; message: string } };
  return {
    opened,
    session,
    post,
    rpc,
    /** The tool's output, or its refusal as `{ refused: { code, message, fix } }`. */
    async call<T = Record<string, never>>(name: string, args: unknown = {}): Promise<T> {
      const answer = (await rpc("tools/call", { name, arguments: args })) as { result?: { structuredContent: unknown; isError: boolean }; error?: unknown };
      if (!answer.result) throw new Error(`${name}: ${JSON.stringify(answer.error)}`);
      return (answer.result.isError ? { refused: answer.result.structuredContent } : answer.result.structuredContent) as T;
    },
  };
}

export const PEER_KEY = randomBytes(24).toString("hex");
/** A master key of this run's own, never a real one: what every instance of a test file wraps the teams' keys with. */
const MASTER_KEY_BYTES = randomBytes(32);
export const MASTER_KEY = new MasterKey(MASTER_KEY_BYTES);

/**
 * A file as MASTER_KEY_FILE names one, for an instance started as a process: this run's key, or `bytes`. It is in
 * a directory of its own, which `remove` takes away.
 */
export function masterKeyFile(bytes: Uint8Array = MASTER_KEY_BYTES): { path: string; remove(): void } {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-master-key-"));
  const path = join(dir, "master-key");
  writeFileSync(path, `${Buffer.from(bytes).toString("base64")}\n`, { mode: 0o600 });
  return { path, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

export function config(db: TestDb, name: string, overrides: Partial<Config> = {}): Config {
  // The name on the direct connection lets a test find it in pg_stat_activity.
  const direct = new URL(db.directUrl);
  direct.searchParams.set("application_name", `listen-${name}`);
  return {
    databaseUrl: db.pooledUrl,
    directUrl: direct.href,
    poolMax: 4,
    prepare: true,
    peerKey: PEER_KEY,
    masterKey: MASTER_KEY,
    http: { hostname: "127.0.0.1", port: 0 },
    peer: { hostname: "127.0.0.1", port: 0 },
    name,
    baseDomain: BASE_DOMAIN,
    ...overrides,
  };
}

type Options = Partial<FrameOptions>;

/** An instance in this process with no timers: the test calls beat() and tick(). */
export const instance = (db: TestDb, name: string, options: Omit<Options, "timers"> & { config?: Partial<Config> } = {}): Promise<Instance> =>
  start(config(db, name, options.config), { areas: AREAS, migrations: MIGRATIONS, ...options, timers: false });

/** Starts a fresh test database, team `"a"`, and two instances (`"one"` and `"two"`). */
export async function startTeamPair(
  options: Omit<Options, "timers"> & { config?: Partial<Config> } = {},
): Promise<{ db: TestDb; a: string; one: Instance; two: Instance }> {
  const db = await database();
  const a = await team(db, "a");
  const one = await instance(db, "one", options);
  const two = await instance(db, "two", options);
  return { db, a, one, two };
}

/** Starts a fresh test database, teams `"a"` and `"b"`, and two instances (`"one"` and `"two"`). */
export async function startTeamsPair(
  options: Omit<Options, "timers"> & { config?: Partial<Config> } = {},
): Promise<{ db: TestDb; a: string; b: string; one: Instance; two: Instance }> {
  const db = await database();
  const [a, b] = [await team(db, "a"), await team(db, "b")];
  const one = await instance(db, "one", options);
  const two = await instance(db, "two", options);
  return { db, a, b, one, two };
}

/** Stops `instances` in parallel, then drops `db`. */
export async function stopCluster(db: TestDb | undefined, ...instances: (Instance | undefined)[]): Promise<void> {
  await Promise.all(instances.map((one) => one?.stop()));
  await db?.drop();
}

/** Polls `look` up to `tries` times (sleeping `intervalMs` and running `between` after each miss) until `ok` matches or it returns a truthy/non-nullish value. */
export async function waitUntil<T>(
  look: () => Promise<T> | T,
  what: string,
  options: { tries?: number; intervalMs?: number; between?: () => Promise<unknown> | unknown; ok: (seen: T) => boolean },
): Promise<T>;
export async function waitUntil<T>(
  look: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  what?: string,
  options?: { tries?: number; intervalMs?: number; between?: () => Promise<unknown> | unknown },
): Promise<T>;
export async function waitUntil<T>(
  look: () => Promise<T> | T,
  what = "it",
  options: { tries?: number; intervalMs?: number; between?: () => Promise<unknown> | unknown; ok?: (seen: T) => boolean } = {},
): Promise<T> {
  const { tries = 500, intervalMs = 20, between, ok } = options;
  for (let i = 0; i < tries; i++) {
    const seen = await look();
    // A column that isn't written yet reads as null: that is not it either.
    if (ok ? ok(seen) : seen !== undefined && seen !== null && seen !== false) return seen;
    if (between) await between();
    await Bun.sleep(intervalMs);
  }
  throw new Error(`${what} never happened`);
}

/** Runs `work` inside a transaction scoped to `teamId` (`fleetd.team`). */
export async function asTeam<T, TxLike = SQL>(db: TestDb, teamId: string, work: (tx: TxLike) => Promise<T>): Promise<T> {
  return await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    return await work(tx as unknown as TxLike);
  });
}
