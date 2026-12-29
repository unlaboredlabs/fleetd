// Pick once, before running any of the command. The caller supplies the box's inventory (including shell
// builtins) and which git actions would run hooks in this repo. A computer still holding the files wins.
export function commandPlace(
  command: string,
  programs: ReadonlySet<string>,
  hooked: ReadonlySet<string>,
  heavyRunning: boolean,
): "box" | "computer" {
  if (heavyRunning || !command.trim() || command.includes("$'")) return "computer";
  // A substitution whose own commands all fit is a word with an unknown value, and so is arithmetic. Any other
  // stays, for the reading below to find.
  for (let before; before !== command;) {
    before = command;
    command = command.replace(substitution, (all, inner: string) => commandPlace(inner, programs, hooked, false) === "box" ? "$_" : all)
      .replace(arithmetic, "$$_");
  }
  // Keep quoted arguments together, including inline scripts and the text of "$(cat <<'EOF'". Only recognize
  // literal words and simple boundaries. A gap (e.g. an open quote or substitution inside double quotes) takes
  // the whole line away.
  const tokens = /[ \t]+(?:\\\n[ \t]*)*|#[^\n]*|\d*>&\d+|&>>?|<<[ \t]*(['"]?)(\w+)\1|\$\(|[()\n;&|]|(?:[^ \t\n;&|()'"`\\]|'[^']*'|"(?:[^"`\\$]|\$(?!\()|\\.|\$\(cat <<[ \t]*'(\w+)'\n(?:(?!\3\n).*\n)*\3\n\s*\))*"|\\.)+/gy;
  let words: string[] = [];
  let depth = 0;
  // Whether what is being read is behind a pipe (or a `||`, for the sake of a plain rule).
  let piped = false;
  while (tokens.lastIndex < command.length) {
    const match = tokens.exec(command);
    if (!match) return "computer";
    const [word, quote, delimiter] = match;
    if (word.startsWith("#") && match.index && !/[ \t\n;&|]/.test(command[match.index - 1]!)) return "computer";
    if (/^[ \t#]/.test(word)) continue;
    // Before a command it stays, as it ends what the shell itself reads there (`time`).
    if (copied.test(word) && !words.every(w => w === "time" || prefixes.has(w))) continue;
    if (delimiter) {
      // Only a simple here-document ending the line. Its contents are data unless the shell expands them.
      const start = command.indexOf("\n", tokens.lastIndex);
      if (start < 0 || !/^\s*(?:>>?\s*[\w./-]+\s*)?$/.test(command.slice(tokens.lastIndex, start))) return "computer";
      const end = new RegExp(`^${delimiter}$`, "m").exec(command.slice(start + 1));
      if (!end || (!quote && /\$\(|`|\\/.test(command.slice(start + 1, start + 1 + end.index)))) return "computer";
      if (!fits(words, programs, hooked, piped, true)) return "computer";
      words = [];
      tokens.lastIndex = start + 1 + end.index + delimiter.length;
      continue;
    }
    if (!/^(?:\$\(|[()\n;&|])$/.test(word)) {
      words.push(word);
      continue;
    }
    // A substitution can supply an argument, never assume it names a known command or git action.
    if (word === "$(") words.push("$");
    if (word === "(" || word === "$(") depth++;
    if (word === ")" && --depth < 0) return "computer";
    if (!fits(words, programs, hooked, piped, false)) return "computer";
    if (words.length || word === "|") piped = word === "|";
    words = [];
  }
  return !depth && fits(words, programs, hooked, piped, false) ? "box" : "computer";
}

// Innermost only. Quotes inside are followed only while they hold nothing that could begin another command. So
// even if this starts in the middle of a quoted text, it can't take a command after that text for a part of it.
const substitution = /[$<]\(((?:[^()'"`\\]|'[^()'"`\\\n;&|]*'|"[^()'"`\\\n;&|]*")*)\)/g;
const arithmetic = /\$\(\((?:[^()'"`\\\n;&|$]|\$(?!\()|\([^()'"`\\\n;&|]*\))*\)\)/g;

const copied = /^\d*>&\d+$/;

// What the shell itself reads before a command.
const prefixes = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{"]);
const ends = new Set(["fi", "done", "}"]);
const shells = new Set(["sh", "bash", "zsh", "ash", "dash", "rbash", "ksh", "eval", "source", ".", "trap", "enable", "fc"]);
// xargs can fill in a program or subcommand from stdin. Only accept targets that take plain file names.
const files = new Set(["wc", "cat", "head", "tail", "ls", "rm", "stat", "du"]);

// These tools take programs or script files through options, including abbreviations of long options.
// Recognize only plain options and literal arguments. A single quoted word can contain a pattern,
// but an expansion, a glob or several pieces of a word could become a different option.
const flags = {
  rg: new Set("-n -i -l -c -g -t -e -F -w -U -C -A -B -m -o -v -S --files --hidden --no-ignore --glob --type --fixed-strings --stats --".split(" ")),
  jq: new Set("-r -c -e -s -n -R -S -rc -cr -re -er --arg --argjson --raw-output --".split(" ")),
  find: new Set("-name -iname -path -type -maxdepth -mindepth -print -print0 -not -o -a -prune -size -mtime -newer".split(" ")),
  sed: new Set(["-n", "-E", "-i"]),
  awk: new Set(["-F:", "-F,", "-F="]),
};

function plain(name: keyof typeof flags, args: string[]): boolean {
  let script: string | undefined;
  for (const word of args) {
    const value = /^'[^']*'$/.test(word) || /^"[^"$\\]*"$/.test(word) ? word.slice(1, -1) : word;
    if (value === word && /['"$\\*?[{~]/.test(word)) return false;
    if (value.startsWith("-")) {
      if (!flags[name].has(value)) return false;
    } else script ??= value;
  }
  // Only literal line selections, and replacements without the flags that run or write something.
  if (name === "sed") return /^(?:\d+(?:,(?:\d+|\$))?)?(?:[pd]|s([/|#,@])(?:(?:\\.|(?!\1)[^\\\n])*\1){2}[gpI\d]*)$/.test(script ?? "");
  // awk runs another program, or writes a file, only by one of these.
  if (name === "awk") return !/system|extension|[|@>]|\\\n/.test(script ?? "@");
  return true;
}

function fits(words: string[], programs: ReadonlySet<string>, hooked: ReadonlySet<string>, piped: boolean, inline: boolean): boolean {
  let i = 0;
  while (i < words.length) {
    const name = words[i++]!;
    // Only first in a pipeline is this the shell's own word, anywhere else it is a program.
    if (name === "time" && !piped && words.slice(0, i - 1).every(w => w === "time" || prefixes.has(w))) continue;
    if (prefixes.has(name) || copied.test(name) || /^[A-Za-z_]\w*=/.test(name)) continue;
    if (ends.has(name)) return !words[i] || words[i]!.startsWith("<");
    if (name === "[[") return true;
    if (name === "for") return words[i + 1] === "in";
    if (!programs.has(name) || shells.has(name)) return false;
    const arg = words[i];
    switch (name) {
      case "command":
        if (arg === "-v" || arg === "-V") return !!words[i + 1] && words.slice(i + 1).every(w => programs.has(w));
        continue;
      case "which":
      case "type":
      case "hash":
        return !!arg && words.slice(i).every(w => programs.has(w));
      case "env":
      case "exec":
      case "time":
      case "nice":
      case "nohup":
      case "setsid":
      case "stdbuf":
      case "builtin":
        continue;
      case "timeout":
        if (!arg || !/^\d+(?:\.\d+)?[smhd]?$/.test(arg)) return false;
        i++;
        continue;
      case "xargs":
        if (arg === "-n" && /^\d+$/.test(words[i + 1] ?? "")) i += 2;
        return files.has(words[i]!) && programs.has(words[i]!);
      case "rg":
      case "find":
      case "awk":
      case "sed":
      case "jq":
        return plain(name, words.slice(i));
      case "git":
        while (words[i] === "-C" || words[i] === "-c" || words[i] === "--no-pager") {
          if (words[i] === "-c" && !/^color\./i.test(words[i + 1] ?? "")) return false;
          i += words[i] === "--no-pager" ? 1 : 2;
        }
        // These modes can invoke arbitrary commands (bisect run, rebase --exec, submodule foreach).
        if (["bisect", "rebase", "submodule"].includes(words[i]!)) return false;
        return !arg || arg === "--version" || (/^[a-z][a-z0-9-]*$/.test(words[i] ?? "") && !hooked.has(words[i]!));
      case "bun":
      case "node":
      case "python":
      case "python3":
        // Bun goes on to run what follows its version.
        if (((arg === "--version" || arg === (name.startsWith("python") ? "-V" : "-v")) && !(name === "bun" && words[i + 1])) || (inline && (!arg || arg === "-"))) return true;
        return !!words[i + 1] && (name.startsWith("python") ? arg === "-c" : /^(-e|-p|--eval|--print)$/.test(arg ?? ""));
      default:
        return true;
    }
  }
  return true;
}
