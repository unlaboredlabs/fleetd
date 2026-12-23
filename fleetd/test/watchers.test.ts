import { afterEach, expect, test } from "bun:test";
import { automations } from "../src/hub/automations/index.ts";
import type { LaunchInput, LaunchOptions } from "../src/hub/executor/sessions.ts";
import { watchers, type WatcherPorts } from "../src/hub/watchers/index.ts";
import { firstDayLine, usage } from "../src/hub/watchers/rules.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";
import { hostStub } from "./host-stub.ts";

const START = Date.parse("2026-11-22T10:00:00Z");

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

type Launched = { machineId: string; input: LaunchInput; options: LaunchOptions };

async function launchWatcher(kind: "main_ci" | "other") {
  const t = testHub(START);
  cleanup = t.done;
  const { hub } = t;
  hub.db.conn
    .query("INSERT INTO repos (machine_id, project_id, checkout_machine_id, checkout_project_id, name, repo_key, base) VALUES (?, ?, ?, ?, 'shop', 'github.com/acme/shop', 'main')")
    .run(PROJECT.machineId, PROJECT.projectId, PROJECT.machineId, PROJECT.projectId);
  const sha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
  const evidence: Record<string, unknown> = {
    "repos/acme/shop/commits/main": { sha },
    [`repos/acme/shop/commits/${sha}/check-runs`]: { check_runs: [{ id: 1, name: "test", status: "completed", conclusion: "failure" }] },
    [`repos/acme/shop/commits/${sha}/status`]: { statuses: [] },
  };
  const launched: Launched[] = [];
  const ports: WatcherPorts = {
    launch: async (machineId, input, options) => {
      launched.push({ machineId, input, options });
      return `th-${launched.length}`;
    },
    stop: async () => {},
    text: async () => undefined,
    cost: async () => undefined,
    host: () => hostStub(async (path) => {
      const key = Object.keys(evidence).find((prefix) => path.startsWith(prefix));
      return key === undefined ? { ok: false, status: 404, message: "Not Found" } : { ok: true, value: evidence[key] };
    }),
  };
  watchers(hub).port = ports;
  const [automation] = automations(hub).create({
    projectRef: PROJECT,
    name: "",
    prompt: "Check that https://shop.example is up.",
    schedule: { tz: "UTC" },
    webhook: true,
    by: "human",
    confirmed: true,
    watch: { kind, every: "hour" },
  });
  await automations(hub).run(automation.automationId, { kind: "manual", by: "human" });
  await automations(hub).settled();
  await watchers(hub).settled();
  return launched[0]!;
}

test("a preset watcher with failed check evidence gets no tools or user servers", async () => {
  const { input, options } = await launchWatcher("main_ci");
  expect(options.onlyTools).toEqual([]);
  expect(options.mcp).toEqual({ userServers: false, servers: [] });
  expect(input.runtimeMode).toBe("approval-required");
});

test("looks on a model without a price say no cost, never $0", () => {
  const run = (more: object) => ({ runId: "r", automationId: "a", trigger: "manual", at: "2026-11-08T10:00:00.000Z", state: "done", ...more }) as never;
  expect(firstDayLine("CI", usage([run({ costUsd: 0.5 }), run({})], 0))).toBe("CI watcher, first day: 2 looks, spoke up 0 times, cost $0.50.");
  const u = usage([run({ costUsd: 0.5 }), run({ noPrice: true })], 0);
  expect(u).toEqual({ runs: 2, spoke: 0, costUsd: 0.5, noPrice: true });
  expect(firstDayLine("CI", u)).toBe("CI watcher, first day: 2 looks, spoke up 0 times.");
});

test("a custom watcher gets WebFetch, WebSearch and nothing that writes", async () => {
  const { options } = await launchWatcher("other");
  expect(options.onlyTools).toEqual(["WebFetch", "WebSearch"]);
});
