import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Program, put } from "./program.ts";
import { snapshot } from "./sqlite.ts";

// The durable conversation is one session.sqlite. Grok also requires its index entry,
// meta.json, which points at the same root as the session manifest inside that database.
function folder(id: string) {
  if (typeof id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error("invalid Grok Build conversation id");
  return `.grok/agent-host/sessions/${id}`;
}

export function conversation(dir: string, state: string, cwd: string): Program["conversation"] {
  const prompt = state + ".prompt-sha";
  return (home, mask, ops, maskBytes) => {
    if (!maskBytes) throw new Error("Grok Build needs a binary conversation mask");
    const wanted = new Set<string>();
    return {
      async restore(bytes) {
        rmSync(state, { force: true });
        rmSync(prompt, { force: true });
        // Start without any installed plugins, stale sockets or unpacked helper from the last process.
        await rm(join(home, ".grok"), { recursive: true, force: true });
        // The CLI asks its supervisor for a bundle and tests its interpreter. Both are
        // placeholders. Only the machine can start the real helper, after verification.
        const capabilities = { grok_host_server: true, grok_host_server_addon: true, grok_host_server_addon_alone: true,
          grok_client_hooks: true, output_cut_off: true, session_mcp_servers: true, script_runtime: true, hosted_mcp_routing: true };
        await put(home, ".grok/helper/manifest.json", JSON.stringify({ capabilities }));
        await put(home, ".grok/helper/bin/host.cjs", "");
        if (!bytes.length) return;
        const at = bytes.indexOf(10);
        if (at < 1 || !bytes.subarray(at + 1, at + 17).equals(Buffer.from("SQLite format 3\0"))) throw new Error("incomplete Grok Build conversation");
        const { id, sha, meta } = JSON.parse(bytes.toString("utf8", 0, at));
        const path = folder(id);
        await put(home, join(path, "session.sqlite"), bytes.subarray(at + 1));
        await put(home, join(path, "meta.json"), JSON.stringify({ ...meta, sessionId: id, workspacePaths: [cwd] }));
        writeFileSync(state, id);
        if (typeof sha === "string") writeFileSync(prompt, sha);
        return path;
      },
      async snapshot(body: any) {
        // The CLI checks the model list and its sign-in before it has a session.
        if (body === undefined && !existsSync(state)) return async () => {};
        const id = readFileSync(state, "utf8").trim();
        const source = join(await realpath(home), folder(id), "session.sqlite");
        const sha = existsSync(prompt) ? readFileSync(prompt, "utf8") : undefined;
        for (const item of body?.input ?? []) if (item.type === "function_call_output") wanted.add(item.call_id);
        const until = Date.now() + 10000;
        for (;;) {
          let meta;
          const bytes = await snapshot("Grok Build", source, dir, db => {
            const row = db.query<{ value: string }, []>("SELECT value FROM ItemTable WHERE key='agentHost:sessionManifest'").get();
            if (!row) return false;
            const { sessionId, origin, createdAtMs, latestRootBlobIdHex } = JSON.parse(row.value);
            if (sessionId !== id || !latestRootBlobIdHex) return false;
            meta = { schemaVersion: 1, origin, createdAtMs, latestRootBlobIdHex, isArchived: false };
            // Both the request and its result carry the same id. Only a tool message proves completion.
            const result = db.query(`SELECT 1 FROM cursorDiskKV WHERE key LIKE 'agentKv:blob:%'
              AND CAST(value AS TEXT) LIKE '{"role":"tool",%' AND instr(value, ?) > 0`);
            return [...wanted].every(call => result.get('"toolCallId":' + JSON.stringify(call)));
          }, mask, maskBytes);
          if (bytes) {
            const saved = Buffer.concat([Buffer.from(JSON.stringify({ id, sha, meta }) + "\n"), bytes]);
            return async ended => {
              await ops.talk(0, saved, ended);
              wanted.clear();
            };
          }
          if (Date.now() >= until) throw new Error("Grok Build has not saved its conversation.");
          await Bun.sleep(20);
        }
      },
    };
  };
}
