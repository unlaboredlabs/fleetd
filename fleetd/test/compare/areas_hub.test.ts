// `--areas`'s seeds (tests/compare/areas.ts) on the open hub itself, not a stand-in: every module's tools served over
// /mcp, with a vault, called through the suite's own seed with a person's admin key. A seed the hub refuses (as the
// vault's personal env item was, once the hub kept one team vault) fails here, not only in a run of the suite by hand.
// And the vault seed's mark sits where only a reveal shows it, so the two-team cases' canary keeps its meaning. Then the
// whole `--areas` contract on it: every tool the hub lists called as a run calls it, and none fails, so a tool the run
// calls wrongly, or a hub answer its schema doesn't hold, fails here too. Its seed puts a bot on a machine that is
// offline, as the cloud's does, so a new bot tool a run's hub refuses without an entry in areas.ts fails here as well.
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";
import mcpToolsText from "../../../app/desktop/src/shared/contracts/schema/McpTools.json" with { type: "text" };
import { areasContract } from "../../../tests/compare/areas.ts";
import type { Team } from "../../../tests/compare/target.ts";
import type { Contract } from "../../../tests/compare/twoTeams.ts";
import { decodeOutput } from "../../src/hub/api/decode.ts";
import { doctor } from "../../src/hub/doctor/index.ts";
import { githubApps } from "../../src/hub/github_app/index.ts";
import { wire as wireLeads } from "../../src/hub/leads/wiring.ts";
import { machineSetup, realPorts } from "../../src/hub/machine_setup/index.ts";
import { serve, stop } from "../../src/hub/http/index.ts";
import { addingGh } from "../../src/hub/projects/discover.ts";
import { people } from "../../src/hub/people/store.ts";
import { build } from "../../src/hub/serve/index.ts";
import { skillFetcher } from "../../src/hub/skills/tools.ts";
import { store } from "../../src/hub/store/hub_store.ts";
import { hubPorts } from "../../src/hub/update/ports.ts";
import { updates } from "../../src/hub/update/tools.ts";
import { vault } from "../../src/hub/vault/index.ts";
import type { ProjectSummary } from "../../src/shared/contracts.ts";
import { ToolError } from "../../src/shared/errors.ts";
import { Failure, type Feed } from "../../src/update/index.ts";
import { hubHome } from "../helpers.ts";
import { contractSchema } from "../../src/shared/contract_schema.ts";

const contract = contractSchema<Contract>(mcpToolsText);
// GitHub, as it answers a code it never gave: every call is Not Found.
const github = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ message: "Not Found" }, { status: 404 }) });
const done: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const close of done) await close();
  await github.stop(true);
});

/** An open hub of its own for a test, as a run's team: served on a free port, its home under $TMPDIR. */
function openHub(): Team {
  const home = hubHome();
  const { hub, tools } = build(home.dir, { host: "127.0.0.1", port: 0 });
  // Run time/metrics reads on the main connection instead of spawning two read-worker threads for one test.
  hub.db.readers = () => undefined;
  // The vault's key in the test's home, not beside it (a hub's own goes in the folder above its home).
  vault(hub, { dir: join(home.dir, "vault"), scryptN: 1024 });
  // Stand-ins for external processes and network calls: gh, ssh, tailscale, git fetch, and the update release feed.
  const d = doctor(hub);
  d.health = async () => ({ ok: true });
  d.runCmd = async () => ({ ran: false, error: "ENOENT" });
  const adding = addingGh(hub);
  const reader = adding.github;
  adding.github = () => Object.assign(reader(), { repoList: async () => ({ owners: [], repos: [], problem: "gh is not here" }) });
  githubApps(hub).setEndpoints({ api: github.url.origin, web: github.url.origin });
  machineSetup(hub).setPorts({
    ...realPorts,
    runner: () => ({ run: async () => ({ code: 255, stdout: "", stderr: "ssh: Could not resolve hostname" }) }),
    hosts: async () => [[], []],
  });
  skillFetcher(hub).fetch = async () => {
    throw new ToolError("failed", "git fetch: Could not resolve host: areas.invalid");
  };
  const offlineFeed: Feed = {
    get: async () => {
      throw new Failure("download", "offline in test");
    },
  };
  updates(hub).setPorts({ ...hubPorts(hub), feed: () => offlineFeed, buildFeed: () => offlineFeed });
  // A lead launches through the executor, as `hub start`'s loops wire it, so lead_start reaches the offline machine.
  wireLeads(hub);
  const owner = people(hub).ensureOwner();
  const server = serve(hub, tools, 0);
  done.push(async () => {
    await stop(server);
    hub.shutdown.abort();
    hub.db.close();
    home.done();
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    key: async ({ name }) => hub.auth.keys.createKeyFor(name, [{ role: "admin", machines: "*" }], "human", owner.personId).key,
    enrol: async () => {
      throw new Error("no machine joins an --areas run");
    },
    // A bot on a machine that joined once and is offline now, as the cloud's seed makes: the bot's tools are called,
    // so a new one a run's hub refuses fails here, not first in the cloud's run.
    seed: async () => {
      const at = "2026-01-01T00:00:00.000Z";
      store(hub).machineUpsert({ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "offline", lastSeenAt: at } as never);
      store(hub).projectsUpsertMany("devbox", [
        { machineId: "devbox", projectId: "areas", title: "Areas", workspaceRoot: "/srv/areas", lastActivityAt: at, threads: { failed: 0, idle: 0, running: 0, waiting: 0 } } as unknown as ProjectSummary,
      ]);
    },
  };
}

test("the whole --areas contract passes on the open hub: each listed tool called, skipped with why, or refused as a run's hub must", async () => {
  const checks = await areasContract(openHub(), contract, (tool, body) => {
    try {
      decodeOutput(tool, body);
      return undefined;
    } catch (e) {
      return String(e);
    }
  }, () => Date.parse("2026-01-02T00:00:00.000Z"));
  expect(checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`)).toEqual([]);
  // Called, not skipped: the ones a run's hub refuses.
  for (const tool of ["github_app_test", "github_app_remove", "doctor_fix", "machine_add_plan", "machine_add", "pair_code_create", "project_image_rebuild", "lead_start"]) {
    expect(checks.find((c) => c.name.startsWith(`MCP ${tool} `))?.skipped).toBeUndefined();
  }
  // Every listed tool in one test: about 2.4 s alone, past the 5 s default beside three other workers on two cores.
}, 30_000);
