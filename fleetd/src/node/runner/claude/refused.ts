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

/** The simple commands of a shell text, each as its words without their quotes, those in a `$(…)` or backticks too.
 * Quoted text, a comment, a redirect's target and a heredoc's lines start none. */
function commands(text: string): string[][] {
  const found: string[][] = [];
  let at = 0;
  const take = (re: RegExp) => {
    re.lastIndex = at;
    const m = re.exec(text);
    if (m) at += m[0].length;
    return m;
  };
  /** Reads a substitution's commands, and gives its own text: claude matches a rule against that as well. */
  const inner = (end: string) => {
    const from = at;
    read(end);
    return text.slice(from, at);
  };
  const read = (end?: string) => {
    let words: string[] = [];
    let word: string | undefined;
    let target: "file" | "heredoc" | undefined;
    const heredocs: string[] = [];
    const add = (s: string) => { word = (word ?? "") + s; };
    const endWord = () => {
      if (word === undefined) return;
      if (target === "heredoc") heredocs.push(word);
      if (!target) words.push(word);
      word = target = undefined;
    };
    const endCommand = () => {
      endWord();
      if (words.length) found.push(words);
      words = [];
    };
    while (at < text.length) {
      if (word === undefined && take(/#[^\n]*/y)) continue;
      const arithmetic = take(/\$?\(\(.*?\)\)/y);
      if (arithmetic) {
        add(arithmetic[0]);
        continue;
      }
      const ansi = take(/\$'((?:\\[^]|[^'\\])*)'/y) ?? take(/'([^']*)'/y);
      if (ansi) {
        add(ansi[1]!);
        continue;
      }
      if (take(/\\\n/y)) continue;
      const c = text[at++]!;
      if (c === end) break;
      if (c === "\\") add(text[at++] ?? "");
      else if (c === '"') {
        add("");
        while (at < text.length && text[at] !== '"') {
          if (take(/\\\n/y)) continue;
          const escaped = take(/\\(["\\$`])/y);
          if (escaped) add(escaped[1]!);
          else if (take(/\$\(/y)) add(`$(${inner(")")}`);
          else if (take(/`/y)) add(`\`${inner("`")}`);
          else add(text[at++]!);
        }
        at++;
      } else if (c === "$" && take(/\(/y)) add(`$(${inner(")")}`);
      else if (c === "`") add(`\`${inner("`")}`);
      else if (c === "<" || c === ">") {
        if (take(/\(/y)) add(`${c}(${inner(")")}`);
        else {
          // A file descriptor before it belongs to the redirect.
          if (/^\d+$/.test(word ?? "")) word = undefined;
          endWord();
          at--;
          target = take(/<<-?(?!<)/y) ? "heredoc" : "file";
          if (target === "file") take(/[<>]+[&|]?/y);
        }
      } else if (c === "\n") {
        endCommand();
        for (const line of heredocs.splice(0)) {
          while (at < text.length && take(/([^\n]*)\n?/y)![1]!.replace(/^\t+/, "") !== line);
        }
      } else if (/\s/.test(c)) endWord();
      else if (c === "&" && text[at] === ">") endWord();
      else if (/[;&|()]/.test(c)) endCommand();
      else add(c);
    }
    endCommand();
  };
  read();
  return found;
}

/** What claude looks past to find a command: a shell's own words and assignments, then the programs that run another. */
const SHELL_WORD = /^(?:if|then|else|elif|while|until|do|!|\{|\w+\+?=[^]*)$/;
const WRAPPER =
  /^(?:timeout|time|nice|nohup|stdbuf|env|sudo|doas|pkexec|watch|ionice|setsid|taskset|chrt|strace|ltrace|flock|script|unshare|nsenter|sandbox-exec|exec|command|builtin|noglob|nocorrect)$/;
const base = (program: string) => (/^\w+\+?=/.test(program) ? program : program.replace(/^.*\//s, ""));

/** A command's words from each place claude may take its program to be. */
function starts(words: string[]): string[][] {
  const split: string[][] = [];
  const at = new Set([0]);
  for (const i of at) {
    const program = words[i] ?? "";
    if (SHELL_WORD.test(program)) at.add(i + 1);
    // `command -v` only looks a program up.
    if (!WRAPPER.test(base(program)) || (program === "command" && /^-\w*[vV]/.test(words[i + 1] ?? ""))) continue;
    // Past the wrapper's options, each perhaps with a value, its assignments and numbers, and flock's or script's file.
    const options = new Set([i + 1]);
    for (const o of options) {
      const word = words[o];
      if (word === undefined) continue;
      at.add(o);
      if (/^(?:-|\d|\w+=)/.test(word)) options.add(o + 1);
      else if (/^(?:flock|script)$/.test(base(program))) at.add(o + 1);
      if (/^-[^=]*$/.test(word)) options.add(o + 2);
      if (/^(?:-c|-S|--command|--split-string)$/.test(word)) split.push(...starts((words[o + 1] ?? "").trim().split(/\s+/)));
    }
  }
  return [...[...at].filter((i) => i < words.length).map((i) => words.slice(i)), ...split];
}

/** The texts claude compares with a rule: a command's words, its program by its bare name too, and what xargs runs. */
const texts = (command: string) =>
  commands(command).flatMap(starts).flatMap((words) => {
    const own = [words, [base(words[0] ?? ""), ...words.slice(1)]].map((w) => w.join(" ").replace(/[ \t]+/g, " "));
    return [...own, ...own.map((t) => t.replace(/^xargs /, ""))];
  });

/** The note for a Bash command one of the role's rules refuses, or undefined. This reads a command much as claude does, not
 * by its code, so the note holds for one that ran as well. */
export function note(command: string, role: string): string | undefined {
  const from = texts(command);
  const hit = rulesOf(role).find(({ pattern }) => {
    const rule = glob(pattern);
    // A trailing ` *` that is the only `*` also matches the bare command.
    const bare = pattern.indexOf("*") === pattern.length - 1 && pattern.endsWith(" *") ? pattern.slice(0, -2) : undefined;
    return from.some((part) => rule.test(part) || part === bare);
  });
  if (!hit) return undefined;
  return (
    `If this command was denied, fleetd's fixed rule \`${hit.rule}\` refused it: no person and no approval check did. ` +
    `Why the rule exists: ${hit.why} It matches a part that only reads or mentions it too. ` +
    "A chained command is refused whole: none of its parts ran, and the other parts can be run on their own. " +
    "If you need the refused part itself, ask for it rather than look for a way around the rule. If the command ran, ignore this."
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
