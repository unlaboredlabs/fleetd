// Today's app's own made-up workspaces for Connections, moved to this moment, for the pictures of both apps.
//
//   bun app/native/qa/connections.ts <empty folder>      (after `node fixtures/build.ts` in app/desktop)
//   FLEETD_FIXTURE=<folder>/connections-fifteen.json cargo run -p ui --example scenes -- --scene connections --snap it.png
//
// Today's app takes the same files with FLEETD_FIXTURE_DIR=<folder> FLEETD_FIXTURE=connections-fifteen.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [out] = process.argv.slice(2);
if (out === undefined) throw new Error("bun app/native/qa/connections.ts <empty folder>");
mkdirSync(out, { recursive: true });

const from = new URL("../../desktop/fixtures/", import.meta.url).pathname;
for (const name of readdirSync(from).filter((f) => f.startsWith("connections-") && f.endsWith(".json"))) {
  const text = readFileSync(path.join(from, name), "utf8");
  const moved = Date.now() - Date.parse((JSON.parse(text) as { now: string }).now);
  // A server's `updatedAt` is its version, which a Test is held against: it stays.
  const move = text.replace(/(?<!"updatedAt": ?)"(20\d\d-\d\d-\d\dT[\d:.]+Z)"/gu, (_, at: string) => `"${new Date(Date.parse(at) + moved).toISOString()}"`);
  writeFileSync(path.join(out, name), move);
}
