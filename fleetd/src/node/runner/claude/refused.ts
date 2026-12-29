// What an agent reads when one of fleetd's Bash rules (./explained.ts) refuses its command. claude answers a call a
// deny rule matches with "Permission to use Bash with command … has been denied." and nothing else: a rule has no field
// for a reason, so an agent took a refused `git config` read for a person's no to the commit chained before it. claude
// does keep a PreToolUse hook's `additionalContext` beside the refusal, so this hook names the rule there. It decides
// nothing: the rules refuse, as before, and a hook that fails or misreads a command changes no answer.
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

const glob = (pattern: string) => new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^]*")}$`);
/** What claude looks past to find a command: assignments, wrappers and a shell's own words. */
const BEFORE = /^(?:\w+=|(?:timeout|time|nice|nohup|stdbuf|env|command|builtin|noglob|if|then|else|elif|while|until|do|!|\{)\s)/;

/** `command` from each place a part of it can start. */
function starts(command: string): string[] {
  const parts = [command, ...[...command.matchAll(/[;&|(`\n]/g)].map((m) => command.slice(m.index + 1))].map((p) => p.trimStart());
  return parts.flatMap((part) => {
    if (!BEFORE.test(part)) return [part];
    const own = part.split(/[;&|(`\n]/, 1)[0]!;
    return [part, ...[...own.matchAll(/\s+/g)].map((m) => part.slice(m.index + m[0].length))];
  });
}

/** The note for a Bash command one of the role's rules refuses, or undefined. This reads a command a little more widely
 * than claude does, so the note holds for one that ran as well. */
export function note(command: string, role: string): string | undefined {
  const from = starts(command);
  const hit = rulesOf(role).find(({ pattern }) => {
    const rule = glob(pattern);
    // A trailing ` *` that is the only `*` also matches the bare command.
    const bare = pattern.indexOf("*") === pattern.length - 1 && pattern.endsWith(" *") ? pattern.slice(0, -2) : undefined;
    return from.some((part) => rule.test(part) || part.trimEnd() === bare);
  });
  if (!hit) return undefined;
  return (
    `If this command was denied, fleetd's fixed rule \`${hit.rule}\` refused it: no person and no approval check did. ` +
    `Why the rule exists: ${hit.why} It matches a part that only reads or mentions it too. ` +
    "A chained command is refused whole: none of its parts ran, and the other parts can be run on their own. " +
    "If you need the refused part itself, ask for it rather than look for a way around the rule. If the command ran, ignore this."
  );
}

/** The hook's answer to a PreToolUse event: the note and no decision, or undefined. */
export function hookAnswer(event: string, role: string): string | undefined {
  const { tool_name: tool, tool_input: input } = JSON.parse(event) as { tool_name?: unknown; tool_input?: { command?: unknown } };
  if (tool !== "Bash" || typeof input?.command !== "string") return undefined;
  const additionalContext = note(input.command, role);
  return additionalContext && JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext } });
}

/** `fleetd refused-hook <role>`: prints the hook's answer, if any. Never fails the call. */
export async function runHook(role: string): Promise<number> {
  try {
    const answer = hookAnswer(await Bun.stdin.text(), role);
    if (answer !== undefined) process.stdout.write(`${answer}\n`);
  } catch {}
  return 0;
}
