import { setup, BOTH, decisions } from "./verify_kit.ts";

setup();

decisions([
  { ends: ["failure", "success"], did: [1, [], []] },
  { ends: ["failure", "failure"], did: [1, ["#2"], []] },
  { ends: ["failure", "cut", "success"], did: [2, [], ["edge"]] },
  { ends: ["failure", "cut", "cut"], did: [2, [], BOTH] },
]);
