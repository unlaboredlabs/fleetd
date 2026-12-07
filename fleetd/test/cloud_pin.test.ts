// The cloud's pin bump after a merge (cloud-pin.yml): a push to main whose CI passed starts fleetd-cloud's
// fleet-pin-bump for that very commit, and the job never fails (the train reads a workflow_run's result on main as
// main's CI): a missing token or a refused dispatch leaves a warning, and the cloud's schedule moves the pin.
import { afterEach, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const TEXT = readFileSync(join(ROOT, ".github/workflows/cloud-pin.yml"), "utf8");
type Step = { env?: Record<string, string>; run?: string };
const WORKFLOW = Bun.YAML.parse(TEXT) as { on: Record<string, { workflows?: string[]; branches?: string[]; types?: string[] }>; permissions: unknown; jobs: Record<string, { if: string; steps: Step[] }> };
const STEP = WORKFLOW.jobs.dispatch!.steps[0]!;

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

test("only a push to main whose CI passed, in this repository, starts it, and it names that very commit", () => {
  expect(Object.keys(WORKFLOW.on)).toEqual(["workflow_run"]);
  expect(WORKFLOW.on.workflow_run).toEqual({ workflows: ["CI"], types: ["completed"], branches: ["main"] });
  const when = WORKFLOW.jobs.dispatch!.if;
  expect(when).toContain("github.event.workflow_run.conclusion == 'success'");
  expect(when).toContain("github.event.workflow_run.event == 'push'");
  // A fork's pull request runs CI too, and a workflow_run has this repository's secrets.
  expect(when).toContain("github.event.workflow_run.head_repository.full_name == github.repository");
  expect(WORKFLOW.permissions).toEqual({});
  expect(STEP.env).toEqual({ GH_TOKEN: "${{ secrets.CLOUD_PIN_TOKEN }}", SHA: "${{ github.event.workflow_run.head_sha }}" });
});

