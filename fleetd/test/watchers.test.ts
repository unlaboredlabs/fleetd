import { afterEach, expect, test } from "bun:test";
import { automations } from "../src/hub/automations/index.ts";
import type { LaunchInput, LaunchOptions } from "../src/hub/executor/sessions.ts";
import { watchers, type WatcherPorts } from "../src/hub/watchers/index.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const START = Date.parse("2026-11-22T10:00:00Z");

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

type Launched = { machineId: string; input: LaunchInput; options: LaunchOptions };

function setup() {
  const t = testHub(START);
  cleanup = t.done;
  const launched: Launched[] = [];
  const ports: WatcherPorts = {
    launch: async (machineId, input, options) => {
      launched.push({ machineId, input, options });
      return `th-${launched.length}`;
    },
    stop: async () => {},
    text: async () => undefined,
    cost: async () => undefined,
    github: async () => ({ ok: false, status: 404, message: "Not Found" }),
  };
  watchers(t.hub).port = ports;
  return { ...t, launched };
}

test("a custom watcher gets WebFetch, WebSearch and nothing that writes", async () => {
  const { hub, launched } = setup();
  const [automation] = automations(hub).create({
    projectRef: PROJECT,
    name: "",
    prompt: "Check that https://shop.example is up.",
    schedule: { tz: "UTC" },
    webhook: true,
    by: "human",
    confirmed: true,
    watch: { kind: "other", every: "hour" },
  });
  await automations(hub).run(automation.automationId, { kind: "manual", by: "human" });
  await automations(hub).settled();
  await watchers(hub).settled();
  const { options } = launched[0]!;
  expect(options.onlyTools).toEqual(["WebFetch", "WebSearch"]);
});
