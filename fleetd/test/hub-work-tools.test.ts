// The tools of wakes, prompts and the shared memory, through the registry as /mcp and /app call them.
import { expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { ENTRIES } from "../src/hub/prompts/entry.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const tools = new Registry();
registerAll(tools);

test("prompt_get lists and shows; prompt_set saves, warns, resets; only admins edit hub-wide", async () => {
  const { hub, done } = testHub();
  const listed = (await tools.call(hub, caller("read"), "prompt_get", {})) as { output: { prompts: { id: string; scope: string }[] } };
  expect(listed.output.prompts.map(p => p.id).sort()).toEqual(ENTRIES.map(p => p.id).sort());
  expect(await tools.call(hub, caller("admin"), "prompt_set", { id: "instructions", scope: "global", text: "Be brief." })).toMatchObject({
    error: { error: { code: "not_found" } },
  });
  expect(await tools.call(hub, caller("read"), "prompt_get", { id: "lead.digest" })).toMatchObject({
    error: { error: { code: "not_found", message: expect.stringContaining("fleetd retired lead.digest") } },
  });
  expect(await tools.call(hub, caller("operate"), "prompt_set", { id: "lead.voice", scope: "global", text: "Be brief." })).toMatchObject({
    error: { error: { code: "forbidden" } },
  });
  const saved = (await tools.call(hub, caller("admin"), "prompt_set", { id: "lead.start", scope: "global", text: "Lead {{nope}}" })) as {
    output: { ref: string; warnings: { code: string }[] };
  };
  expect(saved.output.warnings.map((w) => w.code)).toContain("placeholder_unknown");
  expect(saved.output.warnings.map((w) => w.code)).toContain("placeholder_missing");
  const shown = (await tools.call(hub, caller("read"), "prompt_get", { id: "lead.start" })) as { output: { prompt: { scope: string; effective: { ref: string } } } };
  expect(shown.output.prompt).toMatchObject({ scope: "global", effective: { ref: saved.output.ref } });
  const project = (await tools.call(hub, caller("operate", true), "prompt_set", { id: "lead.start", scope: "project", projectRef: PROJECT, text: "Mine." })) as {
    output: { ref: string };
  };
  expect(project.output.ref).toStartWith("lead.start@");
  expect(await tools.call(hub, caller("admin"), "prompt_set", { id: "lead.start", scope: "global", reset: true })).toMatchObject({
    output: { next: "Reset: the next level's text is in effect." },
  });
  expect(await tools.call(hub, caller("read"), "session_prompt_get", { machineId: "lab-a", threadId: "t9" })).toMatchObject({
    error: { error: { code: "not_found" } },
  });
  done();
});

