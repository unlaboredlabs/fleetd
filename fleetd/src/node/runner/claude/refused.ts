// What an agent reads when one of fleetd's Bash rules (./explained.ts) refuses its command. claude answers a call a
// deny rule matches with "Permission to use Bash with command … has been denied." and nothing else: a rule has no field
// for a reason, so an agent took a refused `git config` read for a person's no to the commit chained before it. claude
// does keep a PreToolUse hook's `additionalContext` beside the refusal, so this hook names the likely rule there. It
// decides nothing: the rules refuse, as before, and a hook that fails or guesses wrong changes no answer.
import type { SessionRole } from "../../sessions/types.ts";
import { DISALLOWED_WHY, TASK_DISALLOWED_WHY } from "./explained.ts";

export const HOOK_COMMAND = "refused-hook";

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** A role's Bash rules, each as its pattern and why it exists. */
const rulesOf = (role: string) =>
  [...DISALLOWED_WHY, ...(role === "worker" ? TASK_DISALLOWED_WHY : [])].flatMap(([rule, why]) => {
    const pattern = rule.match(/^Bash\((.*)\)$/s)?.[1];
    return pattern === undefined ? [] : [{ rule, pattern, why }];
  });

/** Every rule holds one of these: a command with none of them starts no fleetd. */
const WORDS = ["claude", "--no-verify", "core.hooksPath", "core.hookspath"];

/** The PreToolUse hook of a session's Bash calls. The words count only in the call itself, which claude puts after the
 * session's paths. */
export const hookCommand = (fleetd: string[], role: SessionRole) =>
  `call=$(cat); case "$call" in ${WORDS.map((w) => `*'"tool_input":'*${quote(w)}*`).join("|")}) ` +
  `printf '%s' "$call" | ${[...fleetd, HOOK_COMMAND, role].map(quote).join(" ")};; esac; exit 0`;

/** Whether a rule's words all stand in the text, in the rule's order. This reads no shell, so it needs no agreement with
 * how claude does: it also finds commands claude lets run, and misses only a word written in pieces (`cl"aude"`). A word
 * counts whole where the rule sets it off by a space or its own end: `Bash(claude *)` finds `bin/claude`, but no
 * `.claude/` and no `claude.ts`. */
function named(pattern: string, text: string): boolean {
  let at = 0;
  for (const [, before, word, after] of ` ${pattern} `.matchAll(/(?<=([\s*]))([^\s*]+)(?=([\s*]))/g)) {
    const found = new RegExp(`${before === "*" ? "" : "(?<![\\w.-])"}${word!.replace(/[.+?^${}()|[\]\\]/g, "\\$&")}${after === "*" ? "" : "(?![\\w./-])"}`, "g");
    found.lastIndex = at;
    if (!found.test(text)) return false;
    at = found.lastIndex;
  }
  return true;
}

/** The note for a Bash command one of the role's rules may refuse, or undefined. It names a likely cause, not a fact:
 * the hook runs before claude decides, and a person or another rule may refuse the same command. */
export function note(command: string, role: string): string | undefined {
  const whys = new Map<string, string[]>();
  for (const { rule, pattern, why } of rulesOf(role)) if (named(pattern, command)) whys.set(why, [...(whys.get(why) ?? []), `\`${rule}\``]);
  if (!whys.size) return undefined;
  const rules = [...whys].map(([why, names]) => `${names.join(", ")} (${why})`).join("; ");
  return (
    `If this command was denied and the denial gives no reason, the likely cause is a fixed rule of fleetd's: ${rules}. ` +
    "Such a rule also refuses a command that only reads or mentions what it names. " +
    "A chained command is refused whole: none of its parts ran, and the other parts can be run on their own. " +
    "If you need the refused part itself, ask for it rather than look for a way around the rule. " +
    "If a person or another rule gave a reason, or the command ran, ignore this."
  );
}

/** The hook's answer to a PreToolUse event: the note and no decision, or undefined. ../../../cli/refused_hook.ts prints
 * it. */
export function hookAnswer(event: string, role: string): string | undefined {
  const { tool_name: tool, tool_input: input } = JSON.parse(event) as { tool_name?: unknown; tool_input?: { command?: unknown } };
  if (tool !== "Bash" || typeof input?.command !== "string") return undefined;
  const additionalContext = note(input.command, role);
  return additionalContext && JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext } });
}
