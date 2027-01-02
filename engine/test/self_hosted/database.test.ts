// Self-hosted fleetd's own Postgres, the real program on real folders: what a person meets at a first start, after a
// kill, on a full disk or as root.
import { afterAll, expect, spyOn, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { startDatabase } from "../../src/self_hosted/database.ts";
import { build, postgres } from "../../src/self_hosted/postgres_program.ts";
import { testEnv } from "../env.ts";
import { waitUntil } from "../harness.ts";

const uid = process.getuid!();
const gid = process.getgid!();
const linux = process.platform === "linux";
const RUN = join(import.meta.dir, "run.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "own-db-")));
afterAll(() => {
  for (const name of readdirSync(root)) chmodSync(join(root, name), 0o700);
  rmSync(root, { recursive: true, force: true });
});
// A space in it, as macOS's "Application Support" has.
const folder = (name: string) => join(root, `the ${name}`);
const quiet = () => {};
const start = (dir: string) => startDatabase(dir, quiet, build());
const refusal = async (dir: string): Promise<string> => {
  const db = await start(dir).catch((error: Error) => error);
  if (db instanceof Error) return db.message;
  await db.stop();
  return "it started";
};
const query = async <T>(url: string, text: string): Promise<T[]> => {
  const sql = new SQL({ url, max: 1 });
  try {
    return await sql.unsafe(text);
  } finally {
    await sql.close();
  }
};
const server = (dir: string) => Number.parseInt(readFileSync(join(dir, "data/postmaster.pid"), "utf8"), 10);
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
/** Its lock is gone a moment before the process is. */
const gone = (pid: number) => waitUntil(() => !alive(pid));

/** Runs run.ts as a process of its own and answers what it said. */
const run = (command: string[], what: string, dir: string) => {
  const said = Bun.spawnSync([...command, process.execPath, RUN, what, dir], { env: testEnv("runner"), stdout: "pipe", stderr: "pipe" });
  const lines = said.stdout.toString().trim().split("\n").filter(Boolean);
  if (lines.length === 0) throw new Error(`run.ts ${what} said nothing: ${said.stderr}`);
  return Object.assign({}, ...lines.map((line) => JSON.parse(line)));
};
/** As root: by sudo where it asks for no password (CI), else as the root of a user namespace. */
const works = (command: string) => linux && Bun.spawnSync(["sh", "-c", command], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
const sudo = works("sudo -n true");
const places = Object.entries(testEnv("runner")).filter(([name]) => ["PATH", "HOME", "XDG_CACHE_HOME", "TMPDIR"].includes(name));
const asRoot = sudo ? ["sudo", "-n", "env", ...places.map(([name, value]) => `${name}=${value}`)] : ["unshare", "--user", "--map-root-user"];
/** A machine that allows neither skips the tests that need it; CI never does. */
const rootHere = linux && (sudo || works("unshare --user --map-root-user --mount true") || Boolean(process.env.CI));

test("the first start makes a database only this user can open, and a later one finds what it kept", async () => {
  const dir = folder("first");
  let db = await start(dir);
  const password = new URL(db.url).password;
  expect(password).toMatch(/^[0-9a-f]{48}$/);
  expect(db.trouble()).toBeUndefined();
  await query(db.url, "create table kept as select 1 as n");
  const [on] = await query<Record<string, string>>(db.url, "select current_setting('listen_addresses') as listen, current_setting('synchronous_commit') as sync, current_setting('server_encoding') as encoding, current_setting('TimeZone') as zone, (select datlocale from pg_database where datname = 'postgres') as locale");
  expect({ ...on }).toEqual({ listen: "127.0.0.1", sync: "on", encoding: "UTF8", zone: "UTC", locale: "C.UTF-8" });
  const wrong = new URL(db.url);
  wrong.password = "wrong";
  await expect(query(wrong.href, "select 1")).rejects.toThrow("password authentication failed");

  expect(statSync(join(dir, "password")).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "data")).mode & 0o777).toBe(0o700);
  expect(readFileSync(join(dir, "pg.log"), "utf8")).not.toContain(password);
  const args = Bun.spawnSync(["ps", "-ww", "-A", "-o", "args="]).stdout.toString();
  expect(args).toContain(join(dir, "data"));
  expect(args).not.toContain(password);

  const pid = server(dir);
  await Promise.all([db.stop(), db.stop()]);
  await gone(pid);
  expect(db.trouble()).toContain("has stopped. Start fleetd again");

  chmodSync(join(dir, "password"), 0);
  expect(await refusal(dir)).toContain("Start it as the user the folder belongs to");
  expect(existsSync(join(dir, "data/postmaster.pid"))).toBe(false);
  chmodSync(join(dir, "password"), 0o600);

  db = await start(dir);
  expect(await query<{ n: number }>(db.url, "select n from kept")).toHaveLength(1);
  await db.stop();
}, 30_000);

test("a second start is refused, a killed fleetd's Postgres is replaced, and no confirmed row is lost", async () => {
  const dir = folder("killed");
  const child = Bun.spawn([process.execPath, RUN, "write", dir], { env: testEnv("runner"), stdout: "pipe", stderr: "ignore" });
  let said = "";
  let refused = "";
  for await (const chunk of child.stdout) {
    said += new TextDecoder().decode(chunk);
    if (!refused && said.split("\n").length > 100) {
      refused = await refusal(dir);
      // The engine alone, then Postgres in the middle of its writes.
      child.kill("SIGKILL");
    }
  }
  expect(refused).toBe(`fleetd already runs on ${dir}. Stop that one first, or start this one on another folder.`);
  const confirmed = Number(JSON.parse(said.split("\n").at(-2)!));
  const left = server(dir);
  expect(alive(left)).toBe(true);
  let db = await start(dir);
  await gone(left);
  const kept = async () => Number((await query<{ n: string }>(db.url, "select count(*) as n from kept"))[0]!.n);
  expect(confirmed).toBeGreaterThan(90);
  expect(await kept()).toBeGreaterThanOrEqual(confirmed);

  const sql = new SQL({ url: db.url, max: 1 });
  const before = await kept();
  let more = 0;
  const writing = (async () => {
    for (;;) {
      await sql`insert into kept default values`;
      if (++more === 200) process.kill(server(dir), "SIGKILL");
    }
  })();
  await expect(writing).rejects.toThrow();
  await sql.close().catch(() => {});
  expect(more).toBeGreaterThanOrEqual(200);
  expect(await waitUntil(() => db.trouble())).toContain("has stopped");
  await db.stop();
  // By the next start, the dead one's number may be another program's.
  const lock = join(dir, "data/postmaster.pid");
  const old = readFileSync(lock, "utf8").replace(/^\d+/, String(process.ppid));
  writeFileSync(lock, old);
  // A start that may write nothing leaves the lock file as it was.
  expect(run(["sh", "-c", 'ulimit -f 0 && exec "$@"', "sh"], "start", dir).start).toBeDefined();
  expect(readFileSync(lock, "utf8")).toBe(old);
  db = await start(dir);
  expect(await kept()).toBeGreaterThanOrEqual(before + more);
  const stopped = server(dir);
  await db.stop();
  await gone(stopped);
  // A start cut short before Postgres wrote its number.
  writeFileSync(lock, "");
  db = await start(dir);
  await db.stop();
}, 60_000);

test("a Postgres somebody started by hand on the folder never shares it", async () => {
  const dir = folder("by hand");
  await (await start(dir)).stop();
  const lock = join(dir, "data/postmaster.pid");
  const program = join(build().dir, "bin/postgres");
  const env = { ...testEnv("runner"), PGDATA: join(dir, "data") };
  const single = Bun.spawn([program, "--single", "postgres"], { env, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  // Its shared memory's line is the last it writes there, a moment after it made the file.
  const its = await waitUntil(() => existsSync(lock) && /\n *\d+ +\d+ *\n$/.test(readFileSync(lock, "utf8")) && readFileSync(lock, "utf8"));
  expect(its).toStartWith(`-${single.pid}\n`);
  expect(await refusal(dir)).toContain('lock file "postmaster.pid" already exists');
  expect(readFileSync(lock, "utf8")).toBe(its as string);
  single.stdin.end();
  await single.exited;

  // A server is stopped as one of fleetd's own is. A Mac doesn't say what it works on, and Postgres refuses there.
  if (!linux) return;
  const free = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = free;
  free.stop(true);
  const server = Bun.spawn([program, "-p", String(port), "-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories="], { env, stdout: "ignore", stderr: "ignore" });
  await waitUntil(() => existsSync(lock) && readFileSync(lock, "utf8").includes("ready"));
  const db = await start(dir);
  expect(await server.exited).toBe(0);
  await db.stop();
}, 30_000);

test("a port that was taken meanwhile is passed over", async () => {
  const taken = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const listen = spyOn(Bun, "listen").mockReturnValueOnce({ port: taken.port, stop() {} } as never);
  try {
    const db = await start(folder("port"));
    expect(listen).toHaveBeenCalledTimes(2);
    expect(Number(new URL(db.url).port)).not.toBe(taken.port);
    await db.stop();
  } finally {
    listen.mockRestore();
    taken.stop(true);
  }
}, 30_000);

test("a folder it can't use is refused in words, and left as it was", async () => {
  const dir = folder("other");
  const data = join(dir, "data");
  mkdirSync(data, { recursive: true });
  expect(await refusal(dir)).toBe(`${data} is there but holds no database, so fleetd leaves it alone. Move it away, or start fleetd on another folder.`);
  for (const version of ["17", "19"]) {
    writeFileSync(join(data, "PG_VERSION"), `${version}\n`);
    expect(await refusal(dir)).toBe(`The database in ${data} was made by Postgres ${version}, and this fleetd runs Postgres 18. Nothing in it was changed. Start the version of fleetd that last ran on it.`);
  }
  writeFileSync(join(data, "PG_VERSION"), "18\n");
  expect(await refusal(dir)).toContain(`${join(dir, "password")} is missing`);
  expect(readdirSync(data)).toEqual(["PG_VERSION"]);
  chmodSync(data, 0);
  expect(await refusal(dir)).toContain(`fleetd may not use its folder ${dir}`);
  chmodSync(data, 0o700);
  chmodSync(dir, 0);
  expect(await refusal(dir)).toContain("Start it as the user the folder belongs to");
});

test("a database cut short while it was made is made again", async () => {
  const dir = folder("half");
  mkdirSync(join(dir, "data.new/base"), { recursive: true });
  writeFileSync(join(dir, "password"), "");
  const db = await start(dir);
  expect(await query(db.url, "select 1")).toHaveLength(1);
  expect(existsSync(join(dir, "data.new"))).toBe(false);
  await db.stop();
}, 30_000);

test("the program is taken only as pinned, moved in place whole, and needs no network once there", async () => {
  const dir = folder("program");
  mkdirSync(dir);
  const server = Bun.serve({ port: 0, fetch: () => new Response("not the build") });
  try {
    const want = { ...build(), url: String(server.url), dir: join(dir, "18") };
    await expect(postgres(want, quiet)).rejects.toThrow("isn't the pinned build");
    expect(readdirSync(dir)).toEqual([]);
    cpSync(build().dir, want.dir, { recursive: true });
    await server.stop(true);
    expect(await postgres(want, quiet)).toBe(join(want.dir, "bin"));
    await expect(postgres({ ...want, dir: join(dir, "none") }, quiet)).rejects.toThrow("which is needed once");
  } finally {
    await server.stop(true);
  }
  expect(() => build("win32-x64")).toThrow("only for Linux and macOS");
});

test.if(rootHere)("root is refused with what to do, and nothing is made", () => {
  const dir = folder("root");
  const { start } = run(asRoot, "start", dir);
  expect(start).toContain("can't run as root");
  expect(start).toContain("useradd -m fleetd");
  expect(existsSync(dir)).toBe(false);
});

test.if(rootHere)("a full disk is named while running and at the start, and nothing saved is lost", () => {
  const dir = folder("disk");
  mkdirSync(dir);
  // A disk of its own, which goes with the process.
  const user = sudo ? `setpriv --reuid ${uid} --regid ${gid} --clear-groups` : `unshare --user --map-user=${uid} --map-group=${gid}`;
  const mount = `mount -t tmpfs -o size=200m,mode=700,uid=${sudo ? uid : 0},gid=${sudo ? gid : 0} tmpfs "$0" && exec ${user} "$@"`;
  const said = run([...asRoot, "unshare", "--mount", "sh", "-c", mount, dir], "full", dir);
  expect(said).toEqual({
    write: "53100",
    read: 101,
    trouble: `The disk that holds ${dir} is full or almost full. Free some space on it: until then saving may fail. What is there can still be read.`,
    start: `The disk that holds ${dir} is full. Free some space on it, then start fleetd again: what it saved is kept.`,
    again: 101,
  });
}, 60_000);
