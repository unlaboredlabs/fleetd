// Pick once, before running any of the command. The caller supplies the box's inventory (including shell
// builtins) and which git actions would run hooks in this repo. A computer still holding the files wins.
export function commandPlace(
  command: string,
  programs: ReadonlySet<string>,
  hooked: ReadonlySet<string>,
  heavyRunning: boolean,
): "box" | "computer" {
  if (heavyRunning || !command.trim()) return "computer";
  // Keep quoted arguments together, including inline scripts. Only recognize literal words and simple
  // boundaries. A gap (e.g. an open quote or substitution inside double quotes) takes the whole line away.
  const tokens = /[ \t]+|#[^\n]*|\d*>&\d+|<<(['"]?)(\w+)\1|\$\(|[()\n;&|]|(?:[^ \t\n;&|()'"`\\]|'[^']*'|"(?:[^"`\\$]|\$(?!\()|\\.)*"|\\.)+/gy;
  let words: string[] = [];
  let depth = 0;
  while (tokens.lastIndex < command.length) {
    const match = tokens.exec(command);
    if (!match) return "computer";
    const [word, quote, delimiter] = match;
    if (/^[ \t#]/.test(word) || /^\d*>&\d+$/.test(word)) continue;
    if (delimiter) {
      // Only a simple here-document ending the line. Its contents are data unless the shell expands them.
      const start = command.indexOf("\n", tokens.lastIndex);
      if (start < 0 || !/^\s*(?:>>?\s*[\w./-]+\s*)?$/.test(command.slice(tokens.lastIndex, start))) return "computer";
      const end = new RegExp(`^${delimiter}$`, "m").exec(command.slice(start + 1));
      if (!end || (!quote && /\$\(|`|\\/.test(command.slice(start + 1, start + 1 + end.index)))) return "computer";
      if (!fits(words, programs, hooked, true)) return "computer";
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
    if (!fits(words, programs, hooked, false)) return "computer";
    words = [];
  }
  return !depth && fits(words, programs, hooked, false) ? "box" : "computer";
}

const prefixes = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{"]);
const ends = new Set(["fi", "done", "}"]);
const shells = new Set(["sh", "bash", "zsh", "eval", "source", "."]);

function fits(words: string[], programs: ReadonlySet<string>, hooked: ReadonlySet<string>, inline: boolean): boolean {
  let i = 0;
  while (i < words.length) {
    const name = words[i++]!;
    if (prefixes.has(name) || /^[A-Za-z_]\w*=/.test(name)) continue;
    if (ends.has(name)) return !words[i] || words[i]!.startsWith("<");
    if (name === "for") return words[i + 1] === "in";
    if (!programs.has(name) || shells.has(name)) return false;
    const arg = words[i];
    switch (name) {
      case "command":
        if (arg === "-v" || arg === "-V") return true;
        continue;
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
        continue;
      case "find":
        return !words.some((w) => /-(?:exec|ok)/.test(w) || w.includes("$"));
      case "git":
        while (words[i] === "-C" || words[i] === "-c" || words[i] === "--no-pager") {
          if (words[i] === "-c" && !/^color\./i.test(words[i + 1] ?? "")) return false;
          i += words[i] === "--no-pager" ? 1 : 2;
        }
        return !arg || arg === "--version" || (/^[a-z][a-z0-9-]*$/.test(words[i] ?? "") && !hooked.has(words[i]!));
      case "bun":
      case "node":
      case "python":
      case "python3":
        if (arg === "--version" || (inline && (!arg || arg === "-"))) return true;
        return !!words[i + 1] && (name.startsWith("python") ? arg === "-c" : /^(-e|-p|--eval|--print)$/.test(arg ?? ""));
      default:
        return true;
    }
  }
  return true;
}
