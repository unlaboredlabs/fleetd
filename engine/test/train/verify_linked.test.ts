import { setup, OTHER, TEST, linkedChecks } from "./verify_kit.ts";

setup();

linkedChecks([
  { what: "passes when run again", engine: ["cut", "ok"], did: [[], []], asked: ["engine", "tests", "edge"] },
  { what: "fails again", engine: ["cut", "ok"], tests: [TEST, TEST], did: [["#2"], []], asked: ["engine", "tests"] },
  { what: "fails on another test", tests: [TEST, OTHER], did: [[], []], asked: ["tests"] },
  { what: "isn't run again, as GitHub refuses", refused: true, did: [[], ["tests"]], asked: [] },
  { what: "passes, a job beside the check red first", cli: ["##[error]no space left", "ok"], did: [[], []], asked: ["tests", "13"] },
  { what: "passes, the check itself cut off first", edge: ["cut"], did: [[], []], asked: ["edge", "tests", "edge"] },
]);
