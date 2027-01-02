// The frame's own migrations (named `<UTC yyyymmddhhmm>_frame_<what>`), as an area lists its own in its `area.ts`: for the
// tables no area has, as `teams`, `jobs`, `leases` and `instances`.
import botLimits from "../migrations/202612271230_frame_bot_limits.sql" with { type: "text" };
import botRows from "../migrations/202612281200_frame_bot_rows.sql" with { type: "text" };
import hiddenKept from "../migrations/202612291500_frame_hidden_kept.sql" with { type: "text" };
import type { Migration } from "./area.ts";

export const FRAME_MIGRATIONS: readonly Migration[] = [
  { name: "202612271230_frame_bot_limits", sql: botLimits },
  { name: "202612281200_frame_bot_rows", sql: botRows },
  { name: "202612291500_frame_hidden_kept", sql: hiddenKept },
];
