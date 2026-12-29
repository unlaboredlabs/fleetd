import { setup, BOTH, decisions } from "./verify_kit.ts";

setup();

decisions([
  // GitHub failing to run it again, or to say why it was cancelled, at first and for good.
  { ends: ["cut", "success"], down: { rerun: 2 }, did: [1, [], []] },
  { ends: ["cut", "success"], down: { why: 2 }, did: [1, [], []] },
  { ends: ["cut"], down: { rerun: Infinity }, did: [0, [], BOTH] },
  { ends: ["cut"], down: { why: Infinity }, did: [0, [], BOTH] },
]);
