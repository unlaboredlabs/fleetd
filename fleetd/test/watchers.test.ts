// Watchers (src/hub/watchers): automations that look at the bot's own software on a schedule, open no order, and say
// one line in the chat only when something is off. GitHub, the sessions and their answers are fakes on a fake clock.
import { afterEach, expect, test } from "bun:test";
import type { Hub } from "../src/hub/api/hub.ts";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { automations, type NewAutomation } from "../src/hub/automations/index.ts";
import type { LaunchInput, LaunchOptions } from "../src/hub/executor/sessions.ts";
import { events } from "../src/hub/store/events.ts";
import { isoMs } from "../src/hub/store/time.ts";
import {
  watchers,
  type WatcherPorts,
} from "../src/hub/watchers/index.ts";
import type { AutomationWatch } from "../src/shared/contracts.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const MIN = 60_000;
const START = Date.parse("2026-11-22T10:00:00Z");
const SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

type Launched = { machineId: string; input: LaunchInput; options: LaunchOptions };

/** A hub whose bot's repo is github.com/acme/shop, with fake GitHub answers and sessions. */
function setup(answers: Record<string, unknown> = {}) {
  const t = testHub(START);
  cleanup = t.done;
  t.hub.db.conn
    .query("INSERT INTO repos (machine_id, project_id, checkout_machine_id, checkout_project_id, name, repo_key, base) VALUES (?, ?, ?, ?, 'shop', 'github.com/acme/shop', 'main')")
    .run(PROJECT.machineId, PROJECT.projectId, PROJECT.machineId, PROJECT.projectId);
  const launched: Launched[] = [];
  const stopped: string[] = [];
  const said = new Map<string, string>();
  const asked: string[] = [];
  const github = { ...answers } as Record<string, unknown>;
  const ports: WatcherPorts = {
    launch: async (machineId, input, options) => {
      launched.push({ machineId, input, options });
      return `th-${launched.length}`;
    },
    stop: async (thread) => void stopped.push(thread.threadId),
    text: async (thread) => said.get(thread.threadId),
    cost: async () => 0.0123,
    github: async (path) => {
      asked.push(path);
      const key = Object.keys(github).find((k) => path.startsWith(k));
      return key === undefined ? { ok: false, status: 404, message: "Not Found" } : { ok: true, value: github[key] };
    },
  };
  watchers(t.hub).port = ports;
  const wakes: Trigger[] = [];
  leadWakes(t.hub).trigger = (_r, trigger) => void wakes.push(trigger);
  return { ...t, launched, stopped, said, asked, github, wakes };
}

/** Main's CI on acme/shop: its head with one failed and one passed check. */
const failing = (conclusion = "failure") => ({
  "repos/acme/shop/commits/main": { sha: SHA, commit: { message: "Fix the cart\n\nbody", committer: { date: "2026-11-22T09:30:00Z" } } },
  [`repos/acme/shop/commits/${SHA}/check-runs`]: {
    check_runs: [
      { id: 1, name: "test (linux)", status: "completed", conclusion, completed_at: "2026-11-22T09:50:00Z", html_url: "https://github.com/acme/shop/actions/runs/7/job/8" },
      { id: 2, name: "lint", status: "completed", conclusion: "success", completed_at: "2026-11-22T09:40:00Z" },
    ],
  },
  [`repos/acme/shop/commits/${SHA}/status`]: { statuses: [] },
});

const watch = (kind: string, every = "15m", profile?: string): AutomationWatch => ({ kind, every, ...(profile ? { profile } : {}) });

const watcher = (w: AutomationWatch, prompt = "x"): NewAutomation => ({
  projectRef: PROJECT,
  name: "",
  prompt,
  schedule: { tz: "UTC" },
  webhook: true,
  by: "human",
  confirmed: true,
  watch: w,
});

async function settle(hub: Hub): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await Bun.sleep(2);
    await automations(hub).settled();
    await watchers(hub).settled();
  }
}

const chatLines = (hub: Hub) =>
  hub.db
    .all<{ data: string }>("SELECT data FROM chat_messages WHERE machine_id = ? AND project_id = ? ORDER BY seq", [PROJECT.machineId, PROJECT.projectId])
    .map((r) => (JSON.parse(r.data) as { text?: string }).text ?? "");

const orders = (hub: Hub) => hub.db.all<{ n: number }>("SELECT n FROM workstreams").length;

const ended = (hub: Hub, threadId: string, type: "thread.completed" | "thread.failed" = "thread.completed") =>
  events(hub).append({ at: isoMs(hub.clock.now()), type, machineId: PROJECT.machineId, threadId, summary: "ended", data: { threadId } });

test("a look that finds a failed check records Activity and wakes the lead with its evidence, opens no order and keeps its cost", async () => {
  const { hub, launched, said, wakes } = setup(failing());
  const [a] = automations(hub).create(watcher(watch("main_ci")));
  watchers(hub).start();
  const run = await automations(hub).run(a.automationId, { kind: "manual", by: "human" });
  await settle(hub);
  expect(run.state).toBe("running");
  expect(launched.length).toBe(1);
  const { input, options } = launched[0]!;
  // A preset's session has no tools at all: the hub gave it the evidence.
  expect(options.onlyTools).toEqual([]);
  expect(options.mcp).toEqual({ userServers: false, servers: [] });
  expect(input.runtimeMode).toBe("approval-required");
  expect(input.prompt).toContain("acme/shop main is at a1b2c3d4e5f6");
  expect(input.prompt).toContain("- test (linux): failure, finished 2026-11-22 09:50 UTC, 10 min ago (https://github.com/acme/shop/actions/runs/7/job/8)");
  expect(input.prompt).not.toContain("- lint");

  said.set("th-1", "Looked at the checks.\n\ntest (linux) failed on main at a1b2c3d (09:50 UTC): https://github.com/acme/shop/actions/runs/7/job/8");
  ended(hub, "th-1");
  await settle(hub);
  const done = automations(hub).runs(a.automationId, 5)[0]!;
  expect(done.state).toBe("done");
  expect(done.said).toBe("test (linux) failed on main at a1b2c3d (09:50 UTC): https://github.com/acme/shop/actions/runs/7/job/8");
  expect(done.costUsd).toBe(0.0123);
  expect(done.workstreamId).toBeUndefined();
  expect(orders(hub)).toBe(0);
  // No persistent system line is added to chat; Activity records it and the lead is woken with the facts so it writes in its own words.
  expect(chatLines(hub)).toEqual([]);
  expect(events(hub).page(0, ["chat.activity"]).events.map((e) => (e.data as { kind?: string; label: string }))).toEqual([
    expect.objectContaining({ kind: "automation", label: `Main's CI: ${done.said}` }),
  ]);
  expect(wakes).toEqual([
    {
      kind: "line",
      line: "event",
      text: expect.stringContaining(`Watcher "Main's CI" found something: ${done.said}`),
    },
  ]);
  expect(done.messageId).toBeUndefined();
  // Its end is an automation.run event, so the apps read the row and its runs again.
  const ran = events(hub).page(0, ["automation.run"]).events;
  expect(ran.at(-1)?.data).toMatchObject({ runId: done.runId, state: "done", automationId: a.automationId });
  expect(ran.at(-1)?.summary).toContain("spoke up: test (linux) failed");
  const listed = automations(hub).get(a.automationId)!;
  expect(listed.lastDay).toEqual({ runs: 1, spoke: 1, costUsd: 0.0123 });
});

test("an OK answer posts nothing, and the same evidence again starts no session", async () => {
  const { hub, clock, launched, said } = setup(failing("success"));
  const [a] = automations(hub).create(watcher(watch("main_ci")));
  watchers(hub).start();
  await automations(hub).run(a.automationId, { kind: "manual", by: "human" });
  await settle(hub);
  said.set("th-1", "All checks passed.\n**OK**");
  ended(hub, "th-1");
  await settle(hub);
  expect(automations(hub).runs(a.automationId, 5)[0]).toMatchObject({ state: "done", costUsd: 0.0123 });
  expect(chatLines(hub)).toEqual([]);

  clock.ms += 15 * MIN;
  await automations(hub).run(a.automationId, { kind: "manual", by: "human" });
  await settle(hub);
  expect(launched.length).toBe(1);
  const again = automations(hub).runs(a.automationId, 5)[0]!;
  expect(again).toMatchObject({ state: "done", why: "Nothing changed since its last look.", costUsd: 0 });
  expect(events(hub).page(0, ["automation.run"]).events.at(-1)?.data).toMatchObject({ runId: again.runId, state: "done" });
  expect(automations(hub).get(a.automationId)!.lastDay).toEqual({ runs: 2, spoke: 0, costUsd: 0.0123 });
  // list() and get() must agree on the watcher's newest run even when the newest look was quiet (no session started).
  const got = automations(hub).get(a.automationId)!;
  const listed = automations(hub).list(PROJECT).find((x) => x.automationId === a.automationId)!;
  expect(listed.lastRun?.runId).toBe(got.lastRun?.runId);
  expect(listed.lastRun?.why).toBe("Nothing changed since its last look.");
});

test("Something else gets the sentence, WebFetch, WebSearch and nothing that writes", async () => {
  const { hub, launched } = setup();
  const [a] = automations(hub).create(watcher(watch("other", "hour"), "Check that https://shop.example is up."));
  await automations(hub).run(a.automationId, { kind: "manual", by: "human" });
  await settle(hub);
  const { input, options } = launched[0]!;
  expect(options.onlyTools).toEqual(["WebFetch", "WebSearch"]);
  expect(input.prompt).toContain("What to watch, as the person said it: Check that https://shop.example is up.");
  expect(input.prompt).toContain("Look, change nothing");
  expect(input.title).toBe("fleetd watcher: Check that https://shop.example is up.");
});
