// The shared tables' start: one file with every shared table, index, row rule, grant, function and trigger, for an empty
// database. It runs first, before the frame's migrations (./frame_migrations.ts) and the shared areas'.
import sql from "../migrations/start/shared_start.sql" with { type: "text" };
import type { Migration } from "./area.ts";

export const SHARED_START: Migration = { name: "shared_start", sql };
