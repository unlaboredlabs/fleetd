import { BOTH, decisions } from "./verify_kit.ts";

decisions([
  { ends: ["failure", "success"], did: [1, [], []] },
  { ends: ["failure", "failure"], did: [1, ["#2"], []] },
  { ends: ["failure", "cut", "success"], did: [2, [], ["edge"]] },
  { ends: ["failure", "cut", "cut"], did: [2, [], BOTH] },
  { ends: ["failure", "cut", "stopped"], did: [2, [], ["edge"]] },
  { ends: ["failure", "cut", "failure"], did: [2, ["#2"], []] },
]);
