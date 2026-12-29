// machine-image.yml builds the workspace machine's image and runs its walls check only when a file under its paths
// changed. The paths are written out twice, for a pull request and for main: were one list to lose a line, a change
// could pass its pull request unchecked and go red on main, or the other way round.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WORKFLOW = ".github/workflows/machine-image.yml";

type On = { push: { paths: string[] }; pull_request: { paths: string[] } };
type Job = { needs?: string | string[]; if?: string; steps: { uses?: string; with?: { path?: string } }[] };
const text = readFileSync(join(import.meta.dir, "../..", WORKFLOW), "utf8");
const { on, jobs } = Bun.YAML.parse(text) as { on: On; jobs: Record<string, Job> };

test("a pull request and main run the machine image's check for the same files, the workflow's own among them", () => {
  expect(on.pull_request.paths).toEqual(on.push.paths);
  expect(on.push.paths).toContain(WORKFLOW);
});

// The image is published from main by the workflow's last job. Were that job not to wait for one of the others, or
// to go on when one failed, an image whose walls fell in that run would be published all the same.
test("the image is published only from a run in which every other job held", () => {
  const { publish, ...checks } = jobs;
  expect([publish!.needs].flat().sort()).toEqual(Object.keys(checks).sort());
  // A job goes on past one it needs that failed only when its condition asks for the run's state, and a job or a
  // step that is allowed to fail doesn't count as failed.
  expect(publish!.if).not.toMatch(/always|failure|cancelled/);
  expect(text).not.toContain("continue-on-error");
});

test("the programs cache never uploads Antigravity or Grok Build", () => {
  const save = jobs.programs!.steps.find((step) => step.uses?.startsWith("actions/cache/save@"));
  const paths = save?.with?.path?.trim().split("\n");
  expect(paths).toEqual(["claude", "codex", "opencode"].map((name) => "${{ runner.temp }}/machine-programs/programs/" + name));
});
