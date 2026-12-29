// The same row describes what to mount and how to drive it. The machine selects it by name.
export { ProgramHost, type Launch } from "./driver.ts";
export type { Start } from "./program.ts";
export type { Link } from "./operations.ts";
import { antigravity } from "./antigravity.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { grok } from "./grok.ts";
import { opencode } from "./opencode.ts";

export const programs = { claude, codex, antigravity, grok, opencode };
