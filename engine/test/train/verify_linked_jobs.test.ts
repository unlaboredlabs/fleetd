import { setup, EXIT, LINKED, OTHER, PLAIN, TEST, linkedChecks } from "./verify_kit.ts";

setup();

const UNLINKED = `##[error]CI ended failure on 0123456789ab\n${EXIT}`;

linkedChecks([
  { what: "passes, and the check then fails by itself", edge: [LINKED, "##[error]no space left"], did: [["#2"], []], asked: ["tests", "edge"] },
  { what: "fails again, a nightly there still going", nightly: true, tests: [TEST, TEST], did: [["#2"], []], asked: ["tests"] },
  { what: "is flaky, a build broken beside it", tests: [TEST, OTHER], compile: ["error TS2304", "error TS2304"], did: [["#2"], []], asked: ["compile", "tests"] },
  { what: "passes, the link in plain output", says: PLAIN, did: [[], []], asked: ["tests", "edge"] },
  // Nothing tells a report that names no run from a failure of its own: judged as one, the merge is taken back.
  { what: "passes, the check linking no run", says: UNLINKED, did: [["#2"], []], asked: ["edge", "tests"] },
]);
