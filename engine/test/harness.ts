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
import { FakeApp } from "fleetd/fakes/app";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { area as app } from "../src/app/area.ts";
import type { Area } from "../src/area.ts";
import { area as artifacts } from "../src/artifacts/area.ts";
import { area as audit } from "../src/audit/area.ts";
import { area as automations } from "../src/automations/area.ts";
import { area as browser } from "../src/browser/area.ts";
import { area as chat } from "../src/chat/area.ts";
import type { Config } from "../src/config.ts";
import type { Db, Tx } from "../src/db.ts";
import { area as decisions } from "../src/decisions/area.ts";
import { login, pair } from "../src/engine_areas.ts";
import { FRAME_MIGRATIONS } from "../src/frame_migrations.ts";
import { area as github } from "../src/github/area.ts";
import { area as google } from "../src/google/area.ts";
import { area as hosts } from "../src/hosts/area.ts";
import { type Instance, type Options as FrameOptions, start } from "../src/instance.ts";
import { area as keys } from "../src/keys/area.ts";
import { newKey } from "../src/keys/index.ts";
import { area as leads } from "../src/leads/area.ts";
import { area as link } from "../src/link/area.ts";
import { area as machines } from "../src/machines/area.ts";
import { area as mcpServers } from "../src/mcp_servers/area.ts";
import { migrate, SERVICE_ROLE } from "../src/migrate.ts";
import { area as orders } from "../src/orders/area.ts";
import { area as people } from "../src/people/area.ts";
import { accessChanged } from "../src/people/events.ts";
import { area as personal } from "../src/personal/area.ts";
import { area as projects } from "../src/projects/area.ts";
import { hooksForAll } from "../src/seeing.ts";
import { area as shareLinks } from "../src/share_links/area.ts";
import { SHARED_START } from "../src/shared_start.ts";
import { area as status } from "../src/status/area.ts";
import { area as tasks } from "../src/tasks/area.ts";
import { reach } from "../src/tasks/launch.ts";
import type { Machines } from "../src/tasks/tasks.ts";
import { area as train } from "../src/train/area.ts";
import { area as transfer } from "../src/transfer/area.ts";
import { area as vault } from "../src/vault/area.ts";
import { MasterKey } from "../src/vault/master_key.ts";
import { bySystem, viewing } from "../src/viewer.ts";
import { testEnv } from "./env.ts";

export const BASE_DOMAIN = "fleetd.test";

/** Whether a table is a host service's own beside these: a database made here has none. */
export const hostTable = (_name: string): boolean => false;

// What follows a hook is the workspace's work, but for the app's sockets: each of theirs is one person's.
/** The engine's areas, and what an empty database gets for them: the start file, then what was added since. */
export const AREAS: readonly Area[] = [
  app,
  artifacts,
  audit,
  automations,
  browser,
  chat,
  decisions,
  github,
  google,
  hosts,
  keys,
  leads,
  link,
  login,
  machines,
  mcpServers,
  orders,
  pair,
  people,
  personal,
  projects,
  shareLinks,
  status,
  tasks,
  train,
  transfer,
  vault,
].map((area) => (area === app ? area : hooksForAll(area)));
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
  /** Its name in the cluster, and the end of its own connections: once no instance is on it either, `database` copies it. */
  name: string;
  rest(): Promise<void>;
  drop(): Promise<void>;
};

export function superuserUrl(): URL {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is not set: a throwaway Postgres's superuser URL (engine/README.md)");
  return new URL(url);
}

/** The ports `freePort` gives, below those the system gives by itself (from 32768 on), and the next one it tries. */
const OWN_PORTS = { from: 20_000, count: 12_000 };
let nextPort = Math.floor(Math.random() * OWN_PORTS.count);
/**
 * A free port for a process this test starts, which binds it seconds later. The system never gives it to another
 * meanwhile, to listen on or to connect from, as it does one that was free when it gave it itself; and no two calls
 * of a file get the same one.
 */
export async function freePort(): Promise<number> {
  for (let i = 0; i < OWN_PORTS.count; i++) {
    const port = OWN_PORTS.from + (nextPort++ % OWN_PORTS.count);
    try {
      Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }).stop(true);
      return port;
    } catch {
      // Another process has it.
    }
  }
  throw new Error("no free port");
}

/**
 * The HTTP port an instance started as a process (test/tasks/starter.ts) bound, read from the line it
 * prints once it serves. Started with HTTP_ADDR's port 0, it takes a free one from the system: a port picked here and
 * bound there could be another process's by then. What it prints after that line is read and dropped, so it never
 * waits on a full pipe.
 */
export async function servingPort(stdout: ReadableStream<Uint8Array>): Promise<number> {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the instance ended before it served: ${JSON.stringify(seen)}`);
    seen += decoder.decode(value, { stream: true });
    const port = seen.match(/serving on port (\d+)/)?.[1];
    if (port === undefined) continue;
    void (async () => {
      while (!(await reader.read()).done);
    })().catch(() => {});
    return Number(port);
  }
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

/** The bot every workspace of a test has beside its own with TEST_LIMITED_BOT=1. */
export const EXTRA_BOT = { machineId: "extra", projectId: "limited" };

/** How far the workspace's sums and rounds have read, one row or cursor for all its bots. */
const WHOLE_ONLY = ["usage_cursors", "time_cursors", "time_hours", "chat_follow", "lead_follow", "push_follow", "task_follow", "vault_follow", "work_follow"];

/**
 * With TEST_LIMITED_BOT=1 every workspace a test makes has one bot more, limited to nobody, on a computer of its own:
 * the whole suite must end as it does without it. Work for the whole workspace has to take that bot too, and nobody
 * else may meet it.
 */
const EXTRA_LIMITED_BOT = `
  CREATE SCHEMA extra;
  CREATE FUNCTION extra.limited_bot() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
  BEGIN
    INSERT INTO public.projects (team_id, machine_id, project_id, search, last_activity_at, data)
      VALUES (NEW.team_id, '${EXTRA_BOT.machineId}', '${EXTRA_BOT.projectId}', 'extra', '2026-01-01T00:00:00.000Z', '${JSON.stringify({ ...EXTRA_BOT, title: "Extra", workspaceRoot: "/work/limited", threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: "2026-01-01T00:00:00.000Z" })}');
    INSERT INTO public.bot_limits (team_id, machine_id, project_id, limited_by, limited_ms) VALUES (NEW.team_id, '${EXTRA_BOT.machineId}', '${EXTRA_BOT.projectId}', 'test', 0);
    RETURN NULL;
  END $$;
  CREATE TRIGGER extra_limited_bot AFTER INSERT ON teams FOR EACH ROW EXECUTE FUNCTION extra.limited_bot();
  -- They are moved on by nobody who read only a part of the bots: the rest would never be counted.
  CREATE FUNCTION extra.whole_only() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    -- A cursor made at its start says nothing yet.
    IF current_setting('fleetd.hidden', true) LIKE '{"%' AND NOT (TG_OP = 'INSERT' AND (TG_TABLE_NAME LIKE '%\\_follow' OR to_jsonb(NEW) ->> 'value' = '0'))
      -- An hour marked to be added up again is no sum yet.
      AND NOT (TG_TABLE_NAME = 'time_hours' AND to_jsonb(NEW) ->> 'project_version' IS DISTINCT FROM to_jsonb(NEW) ->> 'version' AND to_jsonb(NEW) ->> 'built_version' IS DISTINCT FROM to_jsonb(NEW) ->> 'version')
    THEN RAISE EXCEPTION '% written by one who does not see every bot', TG_TABLE_NAME; END IF;
    RETURN NEW;
  END $$;
  GRANT USAGE ON SCHEMA extra TO PUBLIC;
  ${WHOLE_ONLY.map((table) => `CREATE TRIGGER extra_whole_only BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION extra.whole_only();`).join("\n  ")}`;

/**
 * Takes that bot away again, from a workspace or, with none named, from a database with all of its workspaces: for a
 * test that counts every bot a workspace has, straight from the tables, or looks at the schema itself.
 */
export async function noExtraBot(db: TestDb, teamId?: string): Promise<void> {
  if (process.env.TEST_LIMITED_BOT !== "1") return;
  if (!teamId) await db.admin.unsafe("DROP TRIGGER extra_limited_bot ON teams");
  for (const table of ["bot_limits", "projects"]) await db.admin.unsafe(`delete from ${table} where machine_id = $1 and ($2::uuid is null or team_id = $2::uuid)`, [EXTRA_BOT.machineId, teamId ?? null]);
}

/** A test's own look at a workspace's rows, or its own write: of every bot, also of a limited one. */
export const whole = <T>(db: Pick<Db, "transaction">, teamId: string, work: (tx: Tx) => Promise<T>): Promise<T> => viewing(bySystem("a test's own look at the rows"), () => db.transaction(teamId, work));

/** A migrated database of its own; or, given `from`, a copy of that one with all its rows, for which it is put to rest. */
export async function database(from?: TestDb): Promise<TestDb> {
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
  await from?.rest();
  await underDatabasesLock(maintenance, async (lock) => {
    await lock.unsafe(`CREATE DATABASE ${name} TEMPLATE ${from?.name ?? (await template(lock, root, direct.href))}`);
    // On a clone this applies nothing, and sets the role's password.
    await migrate(admin.href, direct.href, MIGRATIONS);
  });
  const binary = process.env.TEST_PGBOUNCER;
  const pool = binary ? await pooler(binary, root, password) : undefined;
  const pooled = new URL(direct.href);
  if (pool) [pooled.hostname, pooled.port] = ["127.0.0.1", String(pool.port)];
  const sql = new SQL({ url: admin.href, max: 2 });
  let resting: Promise<unknown> | undefined;
  const rest = async () => void (await (resting ??= sql.close().then(() => pool?.stop())));
  const db = { admin: sql, adminUrl: admin.href, pooledUrl: pooled.href, directUrl: direct.href, name, rest, drop: async () => {} };
  // A copy has its original's neighbour.
  const untouched = WITH_NEIGHBOUR && !from ? await neighbour(db) : undefined;
  if (process.env.TEST_LIMITED_BOT === "1" && !from) await sql.unsafe(EXTRA_LIMITED_BOT).simple();
  return {
    ...db,
    async drop() {
      const wrong = resting ? undefined : await untouched?.();
      await rest();
      await maintenance.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
      await maintenance.close();
      if (wrong) throw new Error(wrong);
    },
  };
}

/**
 * Applies a migration's SQL in one transaction as the owner, beside instances still at work on the database, as a
 * deploy does beside the running release: a try Postgres ends in a deadlock with the service's own transactions (its
 * ALTERs take each table alone, one after another, while a transaction of the service holds one and waits for another)
 * is made again.
 */
export async function migrateLive(db: TestDb, sql: string): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      await db.admin.begin((t) => t.unsafe(sql).simple());
      return;
    } catch (error) {
      if ((error as { errno?: unknown }).errno !== "40P01" || tries === 5) throw error;
    }
  }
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
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, data) values (1, 'm1', 'p1', 'W1', 'done', ${{ taskId: "T1", workstreamId: "W1", projectRef, kind: "write", state: "done", title: "the neighbour's" }}::jsonb)`;
    for (const [name, value] of [["deploy.window", "Deploys go out any weekday, the neighbour's"], ["race.winner", "racer next door"]]) {
      const decision = { key: name, scope: { kind: "global" }, value, state: "active", source: "lead", by: `lead:${projectRef.machineId}/${projectRef.projectId}`, at: SEEDED_AT };
      await tx`insert into decisions (key, scope_kind, scope_id, state, source, at_ms, data) values (${name}, 'global', '', 'active', 'lead', ${Date.parse(SEEDED_AT)}, ${decision}::jsonb)`;
    }
  });
  // Every team gets its rows of `prompt_releases` and `prompt_versions` when a service starts.
  const tables = await db.admin<{ name: string }[]>`
    select c.relname as name from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attname = 'team_id'
    where c.relkind = 'r' and c.relnamespace = 'public'::regnamespace and c.relname not in ('prompt_releases', 'prompt_versions') order by 1`;
  const rows = async () => {
    const each = tables.map(({ name }) => `select '${name}' as name, coalesce(string_agg(t::text, E'\\n' order by t::text), '') as rows from "${name}" t where team_id = '${id}'`);
    return new Map((await db.admin.unsafe<{ name: string; rows: string }[]>(each.join(" union all "))).map((row) => [row.name, row.rows]));
  };
  const before = await rows();
  // A test's own writes as the superuser, past row security, are meant for its team: they pass the neighbour's rows by.
  // What the service writes is under its own role, and is what is asked about.
  await db.admin.unsafe(`
    create function neighbour_stays() returns trigger language plpgsql as 'begin return null; end';
    ${tables.filter(({ name }) => before.get(name)).map(({ name }) => `create trigger neighbour_stays before update or delete on "${name}" for each row when (old.team_id = '${id}' and current_user = '${new URL(db.adminUrl).username}') execute function neighbour_stays();`).join("\n")}`).simple();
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

type Options = Partial<FrameOptions> & {
  /** The team's machines as a task's start reaches them; without it, the ones linked to the service (src/tasks/launch.ts). */
  machines?: Machines;
};

/** An area of nothing but its start, which runs before every other's: a task's starts reach `machines` from the first one on. */
const reaching = (machines: Machines): Area => ({ name: "reaching", start: (service) => void (reach(service).machines = machines) });

/** An area a test makes itself, with its hooks for every bot as AREAS has them. */
const served = (area: Area): Area => (area.name === "app" ? area : hooksForAll(area));

/** The header in which a test names its caller's address, as the proxy in front of a service does. */
export const CALLER_HEADER = "x-client-address";
const FRONT: FrameOptions["front"] = { caller: (request) => request.headers.get(CALLER_HEADER) ?? undefined };

/** An instance in this process with no timers: the test calls beat() and tick(). */
export const instance = (db: TestDb, name: string, { machines, areas, ...options }: Omit<Options, "timers"> & { config?: Partial<Config> } = {}): Promise<Instance> => {
  const all = areas ? areas.map(served) : AREAS;
  return start(config(db, name, options.config), { migrations: MIGRATIONS, front: FRONT, ...options, areas: machines ? [reaching(machines), ...all] : all, timers: false });
};

/** Between cases sharing a database, refresh the instances' real-time heartbeats without running area sweeps.
 * With timers off, links otherwise go offline after DEAD_SECONDS even when the test clock stands still. */
export async function refreshInstances(db: TestDb): Promise<void> {
  await db.admin`update instances set seen_at = now()`;
}

/** The most rounds `jobsUntil` runs before it fails. */
const ROUNDS_MAX = 20;

/**
 * The jobs rounds of `on` (each instance's at once) until no job of `kinds` (as `like` takes them) is due and
 * unclaimed, each round followed by `settle`, for what its jobs started beside it. One round needn't run a job a test
 * waits for: an instance runs at most two outside jobs of a team at once (OUTSIDE_PER_TEAM in src/jobs.ts), and a
 * team with a linked machine has others due (its sweep, its watchdog) that may take those places first, as they may
 * a second later in production. Past ROUNDS_MAX rounds it fails, naming the kinds.
 */
export async function jobsUntil(db: TestDb, on: Instance | Instance[], kinds: string[], settle: () => Promise<unknown> = async () => {}): Promise<void> {
  const all = Array.isArray(on) ? on : [on];
  for (let round = 0; round < ROUNDS_MAX; round++) {
    await Promise.all(all.map((one) => one.jobs()));
    await settle();
    const left = await db.admin`
      select 1 from jobs where kind like any (string_to_array(${kinds.join(",")}, ',')) and due_at <= now() and (leased_until is null or leased_until < now()) limit 1`;
    if (left.length === 0) return;
  }
  throw new Error(`a job of ${kinds.join(", ")} was still due after ${ROUNDS_MAX} rounds`);
}

/**
 * An app's socket on `/app` of the team named `teamName`, signed in with `secret` as the apps sign in (the key in the
 * upgrade): its `ready` and its `snapshot` are in. (A machine's link has its own in test/link.)
 */
export async function socket(port: number, path: "/app", teamName: string, secret: string): Promise<{ ws: FakeApp; cursor: number }> {
  const ws = new FakeApp(`ws://127.0.0.1:${port}${path}`, { Host: `${teamName}.${BASE_DOMAIN}`, Authorization: `Bearer ${secret}` });
  await ws.tag("ready");
  const snapshot = await ws.tag("snapshot");
  return { ws, cursor: snapshot.cursor as number };
}

/** The same, streaming the team's events after `cursor` (the snapshot's when not given), as the apps do. */
export async function streaming(port: number, teamName: string, secret: string, cursor?: number): Promise<{ ws: FakeApp; cursor: number }> {
  const opened = await socket(port, "/app", teamName, secret);
  await opened.ws.send({ t: "events", cursor: cursor ?? opened.cursor });
  return opened;
}

export async function event(db: TestDb, teamId: string, type: string, data: unknown = {}): Promise<number> {
  const [row] = await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    return await tx<{ seq: string }[]>`insert into events (created_ms, type, machine_id, data) values (0, ${type}, 'M1', ${{ machineId: "M1", projectId: "test", ...(data as object) }}::jsonb) returning seq`;
  });
  return Number((row as { seq: string }).seq);
}

/** A model connected on fleetd's computers for `teamId` (its workspace's Gemini key, as kept there), as a lead starts
 * there only on a company connected there (src/leads/no_model.ts): with no machine of the team's, Auto's lead runs on
 * Gemini. */
export async function modelConnected(db: TestDb, teamId: string): Promise<void> {
  await db.admin`insert into claude_accounts (team_id, account, data) values (${teamId}, 'gemini',
    ${{ sealedOn: [{ machineId: RUNNER_ID, fingerprint: "ab12cd34" }], updatedAt: new Date(0).toISOString() }}::jsonb) on conflict do nothing`;
}

/** Saves the current `process.env` entries for `vars`, applies `vars`, and returns a function that restores them. */
export function envPatch(vars: Record<string, string | undefined>): () => void {
  const saved = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

/** Starts a fresh test database and one instance (`"one"`). */
export async function startOne(
  options: Omit<Options, "timers"> & { config?: Partial<Config> } = {},
): Promise<{ db: TestDb; one: Instance }> {
  const db = await database();
  const one = await instance(db, "one", options);
  return { db, one };
}

/** Starts a fresh test database and two instances (`"one"` and `"two"`). */
export async function startPair(
  options: Omit<Options, "timers"> & { config?: Partial<Config> } = {},
): Promise<{ db: TestDb; one: Instance; two: Instance }> {
  const db = await database();
  const one = await instance(db, "one", options);
  const two = await instance(db, "two", options);
  return { db, one, two };
}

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

/** Stops `instances` in parallel, runs `between`, then drops `db`. */
export async function stopWith(between: () => unknown, db: TestDb | undefined, ...instances: (Instance | undefined)[]): Promise<void> {
  await Promise.all(instances.map((one) => one?.stop()));
  await between();
  await db?.drop();
}

/** Stops `teams` in parallel, then stops `instances` in parallel, then drops `db`. */
export async function stopTeamsCluster(
  teams: { stop(): Promise<unknown> }[],
  db: TestDb | undefined,
  ...instances: (Instance | undefined)[]
): Promise<void> {
  await Promise.all(teams.map((t) => t.stop()));
  await stopCluster(db, ...instances);
}

/** Closes `nodes`, stops `teams` in parallel, stops `instances` in parallel, then drops `db`. */
export async function stopNodesCluster(
  nodes: { close(): void }[],
  teams: { stop(): Promise<unknown> }[],
  db: TestDb | undefined,
  ...instances: (Instance | undefined)[]
): Promise<void> {
  for (const node of nodes) node.close();
  await stopTeamsCluster(teams, db, ...instances);
}

/** Runs `beat()` on every instance in parallel. */
export async function beatAll(...instances: Instance[]): Promise<void> {
  await Promise.all(instances.map((one) => one.beat()));
}

/** Removes every directory in `dirs` recursively. */
export function cleanDirs(dirs: string[]): void {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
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

/** Creates a person row and a matching human key for `teamId`, returning the key secret. */
export async function personKey(
  db: TestDb,
  teamId: string,
  name: string,
  personId: string,
  options: { role?: string; grant?: Role; keyName?: string; machines?: string[]; createdMs?: number } = {},
): Promise<string> {
  const role = options.role ?? "owner";
  const grant = options.grant ?? (role === "member" ? "operate" : "admin");
  const secret = await key(db, teamId, options.keyName ?? name, { role: grant, human: true, person: personId, machines: options.machines });
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${teamId}, ${personId}, ${name}, ${role}, ${options.createdMs ?? 0}) on conflict do nothing`;
  return secret;
}

/** Limits a bot to `people` (each made a member when new), or opens it to everyone (none given), and tells the apps, unless `told` is false. */
export async function limitBot(db: TestDb, teamId: string, r: { machineId: string; projectId: string }, people?: string[], told = true): Promise<void> {
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    await tx`delete from bot_people where team_id = ${teamId} and machine_id = ${r.machineId} and project_id = ${r.projectId}`;
    await tx`delete from bot_limits where team_id = ${teamId} and machine_id = ${r.machineId} and project_id = ${r.projectId}`;
    if (people) await tx`insert into bot_limits (team_id, machine_id, project_id, limited_by, limited_ms) values (${teamId}, ${r.machineId}, ${r.projectId}, 'test', 1)`;
    for (const [i, person] of (people ?? []).entries()) {
      await tx`insert into people (team_id, person_id, name, role, created_ms) values (${teamId}, ${person}, ${person}, 'member', 0) on conflict do nothing`;
      await tx`insert into bot_people (team_id, machine_id, project_id, person_id, added_by, added_ms) values (${teamId}, ${r.machineId}, ${r.projectId}, ${person}, 'test', ${i + 1})`;
    }
    if (told) await accessChanged(tx as never, 1, r as never, people !== undefined);
  });
}

/** Releases all `n` concurrent callers together once `n` have entered, tracking peak and total concurrency. */
export function barrier(n: number) {
  let active = 0;
  let peak = 0;
  let total = 0;
  const waiters: (() => void)[] = [];
  const enter = async () => {
    total += 1;
    active += 1;
    if (active > peak) peak = active;
    if (waiters.length + 1 >= n) {
      while (waiters.length) waiters.pop()!();
    } else {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    return () => {
      active -= 1;
    };
  };
  return {
    enter,
    get peak() {
      return peak;
    },
    get total() {
      return total;
    },
  };
}
