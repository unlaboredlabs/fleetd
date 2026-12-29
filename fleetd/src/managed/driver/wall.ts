// What a start must have for the walls' check to speak for it. The check (../vm/check/programs) ran each program
// with these settings, against a repository made to try them; a start without one is a start nobody checked. It
// is refused where the machine takes it (../vm/guest/main.ts), never repaired.
import { HOME_IN_BOX } from "../vm/pair.ts";
import type { Start } from "./program.ts";

type Rule = { what: string; holds(start: Start): boolean };
const pair = (flag: string, value: string) => (start: Start) => start.args.some((arg, at) => arg === flag && start.args[at + 1] === value);

const RULES: Record<string, Rule[]> = {
  antigravity: [
    { what: "acp with --gemini-dir in the program's private home", holds: ({ args }) => args.length === 3 && args[0] === "acp" && args[1] === "--gemini-dir" && args[2] === `${HOME_IN_BOX}/.gemini` },
  ],
  grok: [
    { what: "agent stdio without folder trust, memory or subagents", holds: ({ args }) =>
      /^--no-auto-update --no-subagents --no-memory --model grok-[\w.-]+( --reasoning-effort [\w-]+)? agent stdio$/.test(args.join(" ")) },
  ],
  claude: [
    { what: "--strict-mcp-config, so no tool server but the start's own", holds: (start) => start.args.includes("--strict-mcp-config") },
    { what: "no file that calls the folder trusted (hasTrustDialogAccepted)", holds: (start) => !start.files.some((file) => /"hasTrustDialogAccepted"\s*:\s*true/.test(file.text)) },
  ],
  codex: [
    { what: "--disable hooks", holds: pair("--disable", "hooks") },
    { what: "--disable plugins", holds: pair("--disable", "plugins") },
    { what: "no --dangerously-bypass-hook-trust", holds: (start) => !start.args.includes("--dangerously-bypass-hook-trust") },
  ],
};

/** What `start` lacks of the settings the check ran the program `name` with. A program with none named lacks none. */
export const wallOf = (name: string, start: Pick<Start, "args" | "files">): string[] =>
  (Object.hasOwn(RULES, name) ? RULES[name]! : []).filter((rule) => !rule.holds(start as Start)).map((rule) => rule.what);
