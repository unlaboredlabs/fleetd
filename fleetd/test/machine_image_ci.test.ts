// machine-image.yml builds the workspace machine's image and runs its walls check only when a file under its paths
// changed. The paths are written out twice, for a pull request and for main: were one list to lose a line, a change
// could pass its pull request unchecked and go red on main, or the other way round.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WORKFLOW = ".github/workflows/machine-image.yml";

type On = { push: { paths: string[] }; pull_request: { paths: string[] } };
const on = (Bun.YAML.parse(readFileSync(join(import.meta.dir, "../..", WORKFLOW), "utf8")) as { on: On }).on;

test("a pull request and main run the machine image's check for the same files, the workflow's own among them", () => {
  expect(on.pull_request.paths).toEqual(on.push.paths);
  expect(on.push.paths).toContain(WORKFLOW);
});
