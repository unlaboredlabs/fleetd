import { setup, BOTH, decisions } from "./verify_kit.ts";

setup();

decisions([
  { ends: ["cut", "success"], did: [1, [], []] },
  { ends: ["cut", "cut", "success"], did: [1, [], BOTH] },
  { ends: ["cut", "stopped"], did: [1, [], ["edge"]] },
  { ends: ["cut", "failure", "success"], did: [2, [], []] },
  { ends: ["cut", "failure", "cut"], did: [2, [], BOTH] },
  { ends: ["cut", "failure", "failure"], did: [2, ["#2"], []] },
]);
