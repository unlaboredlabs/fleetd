import { setup, decisions } from "./verify_kit.ts";

setup();

decisions([
  { ends: ["cut", "success"], newer: true, did: [1, [], []] },
  { ends: ["cut", "cut"], newer: true, did: [1, [], []] },
  { ends: ["stopped"], newer: true, did: [0, [], []] },
]);
