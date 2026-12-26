// The frame's own migrations (named `<UTC yyyymmddhhmm>_frame_<what>`), as an area lists its own in its `area.ts`: for the
// tables no area has, as `teams`, `jobs`, `leases` and `instances`. None yet since the history closed.
import type { Migration } from "./area.ts";

export const FRAME_MIGRATIONS: readonly Migration[] = [];
