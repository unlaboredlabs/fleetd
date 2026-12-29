import { setup, OTHER, TEST, linkedChecks } from "./verify_kit.ts";

setup();

linkedChecks([
  // A log GitHub doesn't give settles nothing: its job goes again once, then waits, unjudged, until it is read or the watch ends.
  { what: "passes, the check's log not to be had at first", unread: 2, did: [[], []], asked: ["edge", "tests"] },
  { what: "fails on another test, the check's log never to be had", unread: Infinity, held: true, tests: [TEST, OTHER], did: [[], []], asked: ["edge", "tests"] },
  { what: "fails again, the check's log never to be had", unread: Infinity, tests: [TEST, TEST], did: [["#2"], []], asked: ["edge", "tests"] },
  // Nor does one hold back the job that really failed, or that job itself: CI and the check would wait for each other.
  { what: "fails again, the log of a job beside it never to be had", unread: Infinity, of: 100, tests: [TEST, TEST], engine: ["##[error]lost runner", "ok"], did: [["#2"], []], asked: ["12"] },
  { what: "passes, its own log never to be had", unread: Infinity, of: 200, did: [[], []], asked: ["tests", "edge"] },
  { what: "fails again, its first log never to be had, a build beside the check broken", unread: Infinity, of: 2000, tests: [TEST, TEST], cli: ["error TS2304", "error TS2304"], did: [["#2"], []], asked: ["tests", "13"] },
]);
