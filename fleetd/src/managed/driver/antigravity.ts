import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { ACP_ENV, args, ENDPOINT_ENV, FILE_STORAGE, KEY_ENV, spawnEnv, TESTED, type AcpSpec } from "../../node/runner/antigravity_spec.ts";
import { acpDriver } from "../../node/runner/host/session.ts";
import { snapshot } from "./sqlite.ts";
import { type Program, put, shell, type Start, wrapToolServers } from "./program.ts";

/** The stand-in for a person's Google sign-in, given in place of a Gemini key's. */
export const GOOGLE_ENV = "ANTIGRAVITY_TOKEN";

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
  const { [ACP_ENV]: path, [GOOGLE_ENV]: token, ...env } = start.env;
  const file = start.files.find(f => f.path === path);
  if (!file) throw new Error("missing Antigravity launch settings");
  const spec = JSON.parse(file.text) as AcpSpec;
  const key = env[KEY_ENV];
  if (!key === !token || (spec.authMethod === "gemini-api-key") !== !!key) throw new Error("Managed Antigravity needs either a Gemini API key or a Google sign-in.");
  if (key && env[ENDPOINT_ENV] !== modelUrl + "/g") throw new Error("unexpected Antigravity model door");
  const auth = key ? { kind: "key" as const, key, endpoint: modelUrl + "/g" } : { kind: "signin" as const };
  const signIn = key ? { header: "x-goog-api-key" as const, value: key } : { header: "authorization" as const, value: "Bearer " + token, google: true };
  // agy renews a sign-in that looks expired at Google's own address, whatever door it is given. The stand-in never does.
  if (token) start.files.push({ path: join(env.HOME!, ".gemini/antigravity-cli/antigravity-oauth-token"), text: JSON.stringify({
    token: { access_token: token, token_type: "Bearer", refresh_token: "none", expiry: "2099-01-01T00:00:00Z" }, auth_method: "consumer",
  }) });
  wrapToolServers(spec.mcpServers, "Antigravity");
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
          for (const content of (body?.request ?? body)?.contents ?? []) for (const part of content.parts ?? []) {
            if (part.functionResponse?.id) wanted.add(part.functionResponse.id);
          }
          const until = Date.now() + 5000;
          for (;;) {
            const bytes = await snapshot("Antigravity", source, dir, db => saved(db, [...wanted]), mask, maskBytes);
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
        args: [...args(auth, join(env.HOME!, ".gemini")), ...(token ? ["--cloud_code_endpoint", modelUrl] : [])],
        env: { ...spawnEnv(env, auth), [FILE_STORAGE[0]]: FILE_STORAGE[1] },
        signIn,
        driver: acpDriver(start.sessionId, spec, "", env),
      };
    },
    command(argv) {
      const command = shell(argv);
      return command === undefined ? { by: "program" } : { command };
    },
  };
}

function saved(db: Database, ids: string[]) {
  // 1.6.4 stores the call id in both the model's step (15) and the tool's result.
  // Neither a user prompt (14) nor the model asking for a tool proves its result is saved.
  // Cancelled (6) and failed (7) are final too. A running tool (2) has a saved
  // background reply only once Antigravity has written its task details.
  const result = db.query(`SELECT 1 FROM steps WHERE step_type NOT IN (14, 15)
    AND (status IN (3, 4, 6, 7) OR (status = 2 AND length(task_details) > 0))
    AND instr(step_payload, ?) > 0`);
  return ids.every(id => !!result.get(id));
}
