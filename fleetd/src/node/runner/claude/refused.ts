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
 * Quoted text, a comment, a redirect's target and a heredoc's lines start none, but a heredoc with an unquoted
 * delimiter runs its substitutions: its lines are read as `expanded` text. */
function commands(text: string, expanded = false): string[][] {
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
  /** Text the shell expands but doesn't split, up to `end`: a double-quoted string or a heredoc's lines. */
  const expand = (end?: string) => {
    let own = "";
    while (at < text.length && text[at] !== end) {
      if (take(/\\\n/y)) continue;
      const escaped = take(/\\(["\\$`])/y);
      if (escaped) own += escaped[1]!;
      else if (take(/\$\(/y)) own += `$(${inner(")")}`;
      else if (take(/`/y)) own += `\`${inner("`")}`;
      else own += text[at++]!;
    }
    at++;
    return own;
  };
  const read = (end?: string) => {
    // In `found` from its first word on, so a command comes before those inside it.
    let words: string[] = [];
    found.push(words);
    // A here-string's text: claude's rules see it, but it is no program.
    let strings: string[] = [];
    let word: string | undefined;
    let target: "file" | "heredoc" | "string" | undefined;
    let from = 0;
    const heredocs: { delimiter: string; quoted: boolean }[] = [];
    const add = (s: string) => { word = (word ?? "") + s; };
    const endWord = () => {
      if (word === undefined) return;
      if (target === "heredoc") heredocs.push({ delimiter: word, quoted: /['"\\]/.test(text.slice(from, at)) });
      if (target === "string") strings.push(word);
      if (!target) words.push(word);
      word = target = undefined;
    };
    const endCommand = () => {
      endWord();
      words.push(...strings);
      found.push((words = []));
      strings = [];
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
      else if (c === '"') add(expand('"'));
      else if (c === "$" && take(/\(/y)) add(`$(${inner(")")}`);
      else if (c === "`") add(`\`${inner("`")}`);
      else if (c === "<" || c === ">") {
        if (take(/\(/y)) add(`${c}(${inner(")")}`);
        else {
          // A file descriptor before it belongs to the redirect.
          if (/^\d+$/.test(word ?? "")) word = undefined;
          endWord();
          at--;
          target = take(/<<</y) ? "string" : take(/<<-?/y) ? "heredoc" : "file";
          from = at;
          if (target === "file") take(/[<>]+[&|]?/y);
        }
      } else if (c === "\n") {
        endCommand();
        for (const { delimiter, quoted } of heredocs.splice(0)) {
          const lines: string[] = [];
          for (let line; at < text.length && (line = take(/([^\n]*)\n?/y)![1]!).replace(/^\t+/, "") !== delimiter; ) lines.push(line);
          if (!quoted) found.push(...commands(lines.join("\n"), true));
        }
      } else if (/\s/.test(c)) endWord();
      else if (c === "&" && text[at] === ">") endWord();
      else if (/[;&|()]/.test(c)) endCommand();
      else add(c);
    }
    endCommand();
  };
  if (expanded) expand();
  else read();
  return found.filter((words) => words.length);
}

/** What claude looks past to find a command: a shell's own words and assignments, then the programs that run another. */
const SHELL_WORD = /^(?:if|then|else|elif|while|until|do|!|\{|\w+\+?=[^]*)$/;
/** Each program that runs another, with its options that take the next word as their value (claude 2.1.332's lists). */
const WRAPPERS = new Map<string, Set<string>>(
  Object.entries({
    timeout: "-s -k --signal --kill-after",
    nice: "-n --adjustment",
    stdbuf: "-i -o -e",
    env: "-u -C --unset --chdir",
    sudo:
      "-u -g -U -C -D -h -p -r -R -t -T -a --user --group --other-user --close-from --chdir --host --prompt --role --chroot " +
      "--type --command-timeout --auth-type",
    doas: "-a -u -C",
    pkexec: "--user",
    watch: "-n --interval --equexit",
    ionice: "-c -n -p -P -u --class --classdata --pid --pgid --uid",
    taskset: "-c --cpu-list",
    chrt: "-p --pid -T -P -D --sched-runtime --sched-period --sched-deadline",
    strace:
      "-e -o -p -s -E -P -S -a -b -I -u -X -O -U --output --trace --expr --attach --string-limit --env --trace-path --columns " +
      "--user --interruptible --detach-on --const-print-style --summary-sort-by --summary-syscall-overhead --summary-columns",
    ltrace:
      "-a -A -e -l -n -o -p -s -u -x -D -F -w --align --config --debug --indent --library --output --string-max --where",
    flock: "-w -E --timeout --wait --conflict-exit-code",
    script:
      "-E -T -m -o -O -B -I --echo --log-timing --logging-format --output-limit --log-out --log-io --log-in",
    unshare: "-R -w -S -G --setuid --setgid --root --wd --propagation --setgroups --monotonic --boottime",
    nsenter: "-t -S -G --target --setuid --setgid",
    "sandbox-exec": "-f -n -p -D",
    exec: "-a",
    ...Object.fromEntries(["time", "nohup", "setsid", "command", "builtin", "noglob", "nocorrect"].map((w) => [w, ""])),
  }).map(([program, options]) => [program, new Set(options.split(" "))]),
);
/** The options whose value is itself a command: `env -S "git push"`, `--split-string=…` and `-S…` alike. */
const SPLIT: Record<string, RegExp> = {
  env: /^(?:-S|--split-string(?:=|$))([^]*)$/,
  flock: /^(?:-c|--command(?:=|$))([^]*)$/,
  script: /^(?:-c|--command(?:=|$))([^]*)$/,
};
/** The one word a wrapper takes before the command: a time, a priority, a CPU mask, a file. */
const OPERAND: Record<string, RegExp> = { timeout: /^[\d.]+[smhd]?$/, chrt: /^\d+$/, taskset: /^(?:0x)?[\da-f]+$/i, flock: /^/, script: /^/ };
/** The length past which claude doesn't split a command, and compares it as it stands. */
const UNREAD = 10_000;
/** A block, whose text claude reads with its heredocs' lines. */
const BLOCK = /^(?:if|for|while|until|case|select|function|\{)$/;
const base = (program: string) => (/^\w+\+?=/.test(program) ? program : program.replace(/^.*\//s, ""));

/** A command's words from each place claude takes its program to be: at its start, then past each wrapper. `clusters`
 * reads `-nu bob` as `-n -u bob`, which claude tries both ways. */
function starts(words: string[], clusters: boolean): string[][] {
  const found: string[][] = [];
  // Each start is a copy of the words left, so a text of nothing but wrappers ends here.
  for (let left = words; left.length && found.length < 100; ) {
    found.push(left);
    if (SHELL_WORD.test(left[0]!)) {
      left = left.slice(1);
      continue;
    }
    const program = base(left[0]!);
    const values = WRAPPERS.get(program);
    if (!values) break;
    let i = 1;
    let operand = OPERAND[program];
    let split: string | undefined;
    for (; i < left.length; i++) {
      const word = left[i]!;
      const command = SPLIT[program]?.exec(word);
      if (command) {
        split = (command[1] || left[++i] || "").trim();
        if (split) break;
      } else if (word === "--") {
        i += operand && i + 2 < left.length && operand.test(left[i + 1]!) ? 2 : 1;
        break;
      } else if (word.startsWith("-") && (word !== "-" || !OPERAND[program])) {
        // `command -v` only looks a program up.
        if (program === "command" && /^-\w*[vV]/.test(word)) return found;
        const last = clusters && /^-[A-Za-z]+$/.test(word) ? [...word.slice(1)].findIndex((c) => values.has(`-${c}`)) === word.length - 2 : false;
        if (values.has(word) || last) i++;
      } else if (operand?.test(word)) operand = undefined;
      else if (!(/^(?:env|sudo)$/.test(program) && word.includes("="))) break;
    }
    left = split ? split.split(/\s+/) : left.slice(i);
  }
  return found;
}

/** The texts claude compares with a rule for a command's words: from each start, the program by its bare name too, and
 * what xargs runs. */
const texts = (command: string[]) =>
  [false, true].flatMap((clusters) => starts(command, clusters)).flatMap((words) => {
    const own = [words, [base(words[0]!), ...words.slice(1)]].map((w) => w.join(" ").replace(/[ \t]+/g, " "));
    return [...own, ...own.map((t) => t.replace(/^xargs /, ""))];
  });

/** The note for a Bash command one of the role's rules refuses, or undefined. This reads a command much as claude does, not
 * by its code, so the note holds for one that ran as well. */
export function note(command: string, role: string): string | undefined {
  const parts = commands(command);
  const rules = rulesOf(role);
  const matching = (from: string[]) =>
    rules.find(({ pattern }) => {
      const rule = glob(pattern);
      // A trailing ` *` that is the only `*` also matches the bare command.
      const bare = pattern.indexOf("*") === pattern.length - 1 && pattern.endsWith(" *") ? pattern.slice(0, -2) : undefined;
      return from.some((part) => rule.test(part) || part === bare);
    });
  // A chain with a `case`, a function, an array or `${x%…}` in it claude also compares whole, as one text. That comes
  // last, so a rule that one part matches is the one named.
  const whole = command.length > UNREAD || parts.some(([word]) => BLOCK.test(word!)) ? [command.trim().split(/[ \t]+/)] : [];
  const hit = matching(parts.flatMap(texts)) ?? matching([parts.flat(), ...whole].flatMap(texts));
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
