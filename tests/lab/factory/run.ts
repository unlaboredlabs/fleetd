// `npm run factory -- [scenario…]` (in tests/lab): W9's "done when" on a project that isn't fleetd. Each scenario
// gets a hub, a node and a generated project of its own (kit.ts, project.ts), with an offline claude stand-in, so it
// needs no network, no GitHub and no claude login, and runs in CI. Throughput runs by itself, as its checks end near the
// node's first clean-up, 15 s after it links; then the others at the same time, each line of the output under its
// scenario's name. One that fails stops none of the others. FLEETD_BIN (default fleetd/dist/fleetd) is the
// fleetd under test. The run dir is FLEETD_FACTORY_DIR, which must be new or empty and is never deleted; else a new one
// under the temp dir, removed after a pass and kept, with its logs, after a failure or with FLEETD_FACTORY_KEEP=1.
//
// Scenarios still to come, each waiting on the PRs it proves: ledger (#408 #419 #423 #430), the rest of throughput
// (#414 #425 #432 #429 and the fair-share PR), the rest of self-healing (#426 and PR5), metrics (#416 #421 #428).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { lane, log, ok } from "../harness.ts";
import { withFactory } from "./kit.ts";
import { SCENARIOS } from "./scenarios.ts";

async function main() {
  const wanted = process.argv.slice(2);
  const unknown = wanted.filter((w) => !SCENARIOS.some((s) => s.name === w));
  if (unknown.length > 0) throw new Error(`unknown scenario ${unknown.join(", ")}; known: ${SCENARIOS.map((s) => s.name).join(", ")}`);
  const given = process.env.FLEETD_FACTORY_DIR;
  if (given !== undefined && fs.existsSync(given) && fs.readdirSync(given).length > 0) {
    throw new Error(`FLEETD_FACTORY_DIR=${given} is not empty; give a new or empty directory (the lab never deletes one you give it)`);
  }
  const root = given === undefined ? fs.mkdtempSync(path.join(os.tmpdir(), "fleetd-factory-")) : path.resolve(given);
  fs.mkdirSync(root, { recursive: true });
  let failed = true;
  try {
    const chosen = SCENARIOS.filter((s) => wanted.length === 0 || wanted.includes(s.name));
    const why: string[] = [];
    const start = (scenario: (typeof SCENARIOS)[number]) =>
      lane.run(scenario.name, async () => {
        try {
          await withFactory(path.join(root, scenario.name), scenario.run);
          ok(`scenario ${scenario.name} passed`);
        } catch (e) {
          why.push(`${scenario.name}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
        }
      });
    const alone = (s: (typeof SCENARIOS)[number]) => s.name === "throughput";
    for (const scenario of chosen.filter(alone)) await start(scenario);
    await Promise.all(chosen.filter((s) => !alone(s)).map(start));
    if (why.length > 0) throw new Error(why.join("\n"));
    failed = false;
    log("PASS");
  } finally {
    if (failed || given !== undefined || process.env.FLEETD_FACTORY_KEEP === "1") log(`run dir kept: ${root} (logs/ in each scenario's dir)`);
    else fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  log(`FAIL ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exitCode = 1;
});
