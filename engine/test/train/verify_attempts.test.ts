import { setup, OTHER, TEST, linkedChecks } from "./verify_kit.ts";

setup();

linkedChecks([
  // The result of the previous merge or a previous attempt is needed to decide this one.
  { what: "fails again since the merge before", tests: [TEST, TEST], before: "failure", did: [["#1"], []], asked: ["tests", "90"] },
  { what: "fails on another test, the merge before green", tests: [TEST, OTHER], before: "success", did: [[], []], asked: ["tests", "90"] },
  // And no merge is taken back on one: the job's first and second log are both read before it counts as failed again.
  { what: "fails on another test, its first log not to be had at first", unread: 4, of: 2000, tests: [TEST, OTHER], did: [[], []], asked: ["tests"] },
  { what: "fails again, its first log not to be had at first", unread: 4, of: 2000, tests: [TEST, TEST], did: [["#2"], []], asked: ["tests"] },
  { what: "fails again, its first log never to be had", unread: Infinity, of: 2000, held: true, tests: [TEST, TEST], did: [[], []], asked: ["tests"] },
  { what: "fails on another test, its second log not to be had at first", unread: 2, of: 2001, tests: [TEST, OTHER], edge: ["ok"], did: [[], []], asked: ["tests"] },
]);
