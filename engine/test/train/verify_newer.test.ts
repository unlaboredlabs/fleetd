import { BOTH, decisions } from "./verify_kit.ts";

decisions([
  { ends: ["cut", "success"], newer: true, did: [1, [], []] },
  { ends: ["cut", "cut"], newer: true, did: [1, [], []] },
  { ends: ["stopped"], newer: true, did: [0, [], []] },
  // `edge` red on its own before the cut-off, and again before it, or once the job had run again: its merge's failure.
  { ends: ["cut", "failure", "success"], own: -1, did: [2, ["#2"], []] },
  { ends: ["cut", "failure", "success"], own: 60, did: [2, ["#2"], []] },
  // Beside a second cut-off it may as well repeat that.
  { ends: ["cut", "cut"], own: 60, did: [1, [], BOTH] },
]);
