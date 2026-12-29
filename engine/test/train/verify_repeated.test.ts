import { setup, BOTH, decisions } from "./verify_kit.ts";

setup();

decisions([
  { ends: ["failure", "cut", "stopped"], did: [2, [], ["edge"]] },
  { ends: ["failure", "cut", "failure"], did: [2, ["#2"], []] },
  // `edge` red on its own before the cut-off, and again before it, or once the job had run again: its merge's failure.
  { ends: ["cut", "failure", "success"], own: -1, did: [2, ["#2"], []] },
  { ends: ["cut", "failure", "success"], own: 60, did: [2, ["#2"], []] },
  // Beside a second cut-off it may as well repeat that.
  { ends: ["cut", "cut"], own: 60, did: [1, [], BOTH] },
]);
