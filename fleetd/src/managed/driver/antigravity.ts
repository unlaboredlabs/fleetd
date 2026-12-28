import { Database } from "bun:sqlite";
import { constants, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { lstat, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ACP_ENV, args, ENDPOINT_ENV, FILE_STORAGE, KEY_ENV, spawnEnv, TESTED, type AcpSpec } from "../../node/runner/antigravity_spec.ts";
import { acpDriver } from "../../node/runner/host/session.ts";
import { KEY_SHAPES } from "../../shared/session_copy.ts";
import { type Program, put, shell, type Start } from "./program.ts";

export const antigravity = {
  name: "antigravity", files: `/data/programs/antigravity/${TESTED}`, start: "antigravity", keeps: [],
  shares: [], own: [], memoryMb: 1024, processes: 256,
  prepare,
};

function database(id: string) {
  if (typeof id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error("invalid Antigravity conversation id");
  return `.gemini/antigravity-cli/conversations/${id}.db`;
}

function prepare(start: Start, dir: string, modelUrl: string): Program {
  const { [ACP_ENV]: path, ...env } = start.env;
  const file = start.files.find(f => f.path === path);
  if (!file) throw new Error("missing Antigravity launch settings");
  const spec = JSON.parse(file.text) as AcpSpec;
  const key = env[KEY_ENV];
  if (!key || spec.authMethod !== "gemini-api-key") {
    throw new Error("Managed Antigravity needs a Gemini API key. Use a regular agent for Google sign-in.");
  }
  const auth = { kind: "key" as const, key, endpoint: modelUrl + "/g" };
  if (env[ENDPOINT_ENV] !== auth.endpoint) throw new Error("unexpected Antigravity model door");
  // Only an executable in the command box can be a tool server. Keep its argv as words.
  for (const entry of spec.mcpServers) {
    const server = entry as { command: string; args: string[] };
    if (!server.command || !Array.isArray(server.args)) throw new Error("Managed Antigravity needs a command for each tool server.");
    if (server.command === "/bin/sh" && server.args[0] === "-c" && server.args[1] === 'exec "$@"' && server.args[2] === "tool-server") continue;
    server.args = ["-c", 'exec "$@"', "tool-server", server.command, ...server.args];
    server.command = "/bin/sh";
  }
  // The host alone writes ACP's session id and prompt hash. Neither path comes from inside a box.
  const state = join(dir, "fleetd-session");
  spec.stateFile = state;
  const prompt = state + ".prompt-sha";
  return {
    conversation(home, mask, ops, maskBytes) {
      if (!maskBytes) throw new Error("Antigravity needs a binary conversation mask");
      const wanted = new Set<string>();
      return {
        async restore(bytes) {
          rmSync(state, { force: true });
          rmSync(prompt, { force: true });
          if (!bytes.length) return;
          const at = bytes.indexOf(10);
          if (at < 1 || !bytes.subarray(at + 1, at + 17).equals(Buffer.from("SQLite format 3\0"))) throw new Error("incomplete Antigravity conversation");
          const { id, sha } = JSON.parse(bytes.toString("utf8", 0, at));
          const file = database(id);
          await put(home, file, bytes.subarray(at + 1));
          for (const side of ["-wal", "-shm", "-journal"]) await rm(join(home, file + side), { force: true });
          writeFileSync(state, id);
          if (typeof sha === "string") writeFileSync(prompt, sha);
          return file;
        },
        async snapshot(body: any) {
          const id = readFileSync(state, "utf8").trim();
          const source = join(await realpath(home), database(id));
          const sha = existsSync(prompt) ? readFileSync(prompt, "utf8") : undefined;
          for (const content of body?.contents ?? []) for (const part of content.parts ?? []) {
            if (part.functionResponse?.id) wanted.add(part.functionResponse.id);
          }
          const until = Date.now() + 5000;
          for (;;) {
            const bytes = await snapshot(source, dir, [...wanted], mask, maskBytes);
            if (bytes) {
              const header = Buffer.from(JSON.stringify({ id, sha }) + "\n");
              const saved = Buffer.concat([header, bytes]);
              return async ended => {
                await ops.talk(0, saved, ended);
                wanted.clear();
              };
            }
            if (Date.now() >= until) throw new Error("Antigravity has not saved its conversation");
            await Bun.sleep(20);
          }
        },
      };
    },
    start() {
      return {
        args: args(auth, join(env.HOME!, ".gemini")),
        env: { ...spawnEnv(env, auth), [FILE_STORAGE[0]]: FILE_STORAGE[1] },
        signIn: { header: "x-goog-api-key", value: key },
        driver: acpDriver(start.sessionId, spec, "", env),
      };
    },
    command(argv) {
      const command = shell(argv);
      return command === undefined ? { by: "program" } : { command };
    },
  };
}

// Never let SQLite create a journal or follow a link in the running program's home. Copy a stable
// database and WAL into the host's own folder, then let SQLite read committed transactions there.
async function stamp(path: string) {
  const s = await lstat(path, { bigint: true }).catch(e => {
    if (e.code !== "ENOENT") throw e;
  });
  if (!s) return;
  if (!s.isFile() || s.nlink !== 1n) throw new Error("unexpected Antigravity database file");
  return `${s.ino}:${s.size}:${s.ctimeNs}`;
}

async function snapshot(source: string, dir: string, ids: string[], mask: (text: string) => string, maskBytes: (bytes: Uint8Array) => boolean) {
  const temp = await mkdtemp(join(dir, "conversation-"));
  const file = join(temp, "copy.db");
  try {
    const files = [source, source + "-wal"];
    const before = await Promise.all(files.map(stamp));
    if (!before[0]) return;
    for (const [i, path] of files.entries()) {
      if (!before[i]) continue;
      const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const actual = await realpath(process.platform === "linux" ? `/proc/self/fd/${f.fd}` : path);
        if (actual !== path || !(await f.stat()).isFile()) throw new Error("unexpected Antigravity database path");
        await writeFile(i ? file + "-wal" : file, await f.readFile());
      } finally {
        await f.close();
      }
    }
    const after = await Promise.all(files.map(stamp));
    if (before.some((s, i) => after[i] !== s)) return;
    const db = new Database(file, { readwrite: true, create: false });
    try {
      db.run("PRAGMA trusted_schema = OFF");
      // 1.6.4 stores the call id in both the model's step (15) and the tool's result.
      // Neither a user prompt (14) nor the model asking for a tool proves its result is saved.
      // Cancelled (6) and failed (7) are final too. A running tool (2) has a saved
      // background reply only once Antigravity has written its task details.
      const result = db.query(`SELECT 1 FROM steps WHERE step_type NOT IN (14, 15)
        AND (status IN (3, 4, 6, 7) OR (status = 2 AND length(task_details) > 0))
        AND instr(step_payload, ?) > 0`);
      if (ids.some(id => !result.get(id))) return;
      db.run("PRAGMA journal_mode = DELETE");
      db.transaction(() => scrub(db, mask, maskBytes))();
      db.run("VACUUM");
      return db.serialize();
    } finally {
      db.close();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// A failed mask aborts the checkpoint. Antigravity's protobuf fields must keep their exact byte length.
function scrub(db: Database, mask: (text: string) => string, maskBytes: (bytes: Uint8Array) => boolean) {
  const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
  for (const { name } of db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    const table = quote(name);
    for (const { name } of db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all()) {
      const column = quote(name);
      const query = db.query<{ id: number; v: string | Uint8Array }, []>(`SELECT rowid AS id, ${column} AS v FROM ${table} WHERE typeof(${column}) IN ('text','blob')`);
      for (const { id, v } of query.all()) {
        let next: string | Uint8Array;
        if (typeof v === "string") {
          next = mask(v);
          if (next === v) continue;
        } else {
          const blob = Buffer.from(v);
          const text = blob.toString("latin1");
          let changed = maskBytes(blob);
          for (const shape of KEY_SHAPES) for (const match of text.matchAll(shape)) {
            blob.fill(42, match.index, match.index + match[0].length);
            changed = true;
          }
          if (!changed) continue;
          next = blob;
        }
        db.query(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`).run(next, id);
      }
    }
  }
}
