// A command runs in the box only if its answer is the same in both places. What setup installed, the machine itself and
// every file outside the folders kept in step are the computer's, so a command that asks about one of those goes there,
// as does one that can't be read for sure.
import { posix } from "node:path";
import { HOME, keepsHome, TMP } from "./files.ts";

// Pick once, before running any of the command. The caller supplies the box's inventory (including shell
// builtins), which git actions would run hooks in this repo, and the folder it runs in. A computer still holding the
// files wins.
export function commandPlace(
  command: string,
  programs: ReadonlySet<string>,
  hooked: ReadonlySet<string>,
  heavyRunning: boolean,
  cwd: string,
): "box" | "computer" {
  if (heavyRunning || !command.trim() || command.includes("$'")) return "computer";
  const own = keepsHome(cwd) ? HOME : /^\/home\/fleetd\/work\/[^/]+/.exec(cwd)?.[0];
  const box = { programs, hooked, cwd, kept: [TMP, SAVED, ...(own ? [own] : [])], sets: setIn(command) };
  return !moved.test(command) && inStep(cwd, box) && allFit(command, box) ? "box" : "computer";
}

/** Where Claude Code saves an output that is too long to show. Only the box is shown it, so what reads it needs no computer. */
const SAVED = `${HOME}/.claude/projects`;

/** What decides for every part of one command. `kept`: the folders the box has as they are. `sets`: the variables it gives a value. */
type Box = { programs: ReadonlySet<string>; hooked: ReadonlySet<string>; cwd: string; kept: string[]; sets: ReadonlySet<string> };

function allFit(command: string, box: Box): boolean {
  // A substitution whose own commands all fit is a word with an unknown value, and so is arithmetic. Any other
  // stays, for the reading below to find.
  for (let before; before !== command;) {
    before = command;
    command = command.replace(substitution, (all, inner: string) => inner.trim() && allFit(inner, box) ? "${_}" : all)
      .replace(arithmetic, () => "${_}");
  }
  // Keep quoted arguments together, including inline scripts and the text of "$(cat <<'EOF'". Only recognize
  // literal words and simple boundaries. A gap (e.g. an open quote or substitution inside double quotes) takes
  // the whole line away.
  const tokens = /[ \t]+(?:\\\n[ \t]*)*|#[^\n]*|\d*>&\d+|&>>?|<<[ \t]*(['"]?)(\w+)\1|\$\(|[()\n;&|]|(?:[^ \t\n;&|()'"`\\]|'[^']*'|"(?:[^"`\\$]|\$(?!\()|\\.|\$\(cat <<[ \t]*'(\w+)'\n(?:(?!\3\n).*\n)*\3\n\s*\))*"|\\.)+/gy;
  let words: string[] = [];
  // The folder it is in by now, and those that the open parentheses go back to.
  const at = [box.cwd];
  // Whether what is being read is behind a pipe (or a `||`, for the sake of a plain rule).
  let piped = false;
  while (tokens.lastIndex < command.length) {
    const match = tokens.exec(command);
    if (!match) return false;
    const [word, quote, delimiter] = match;
    if (word.startsWith("#") && match.index && !/[ \t\n;&|]/.test(command[match.index - 1]!)) return false;
    if (/^[ \t#]/.test(word)) continue;
    // Before a command it stays, as it ends what the shell itself reads there (`time`).
    if (copied.test(word) && !words.every(w => w === "time" || prefixes.has(w))) continue;
    if (delimiter) {
      // Only a simple here-document ending the line. Its contents are data unless the shell expands them.
      const start = command.indexOf("\n", tokens.lastIndex);
      if (start < 0 || !/^\s*(?:>>?\s*[\w./-]+\s*)?$/.test(command.slice(tokens.lastIndex, start))) return false;
      const end = new RegExp(`^${delimiter}$`, "m").exec(command.slice(start + 1));
      if (!end) return false;
      const text = command.slice(start + 1, start + 1 + end.index);
      if (!quote && (/\$\(|`|\\/.test(text) || expanded(text, box) === undefined)) return false;
      const to = read(command.slice(tokens.lastIndex, start).replace(/[>\s]/g, ""), box);
      if (to === undefined || elsewhere(to, at.at(-1)!, box)) return false;
      if (!fits(words, box, at, piped, quote || !text.includes("$") ? text : "$")) return false;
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
    if (!fits(words, box, at, piped)) return false;
    if (word === "(" || word === "$(") at.push(at.at(-1)!);
    if (word === ")" && (at.pop(), !at.length)) return false;
    if (words.length || word === "|") piped = word === "|";
    words = [];
  }
  return at.length === 1 && fits(words, box, at, piped);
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
  // awk runs another program, writes a file, or reads one that isn't an argument, only by one of these.
  if (name === "awk") return !/system|extension|getline|ENVIRON|[|@>]|\\\n/.test(script ?? "@");
  if (name === "jq") return !/(?<![.\w])env\b|\$ENV/.test(script ?? "");
  return true;
}

/** `at`: its last is the folder these words run in, and `cd` changes it. `inline`: the text of a here-document. */
function fits(words: string[], box: Box, at: string[], piped: boolean, inline?: string): boolean {
  const { programs, hooked } = box;
  const here = at.at(-1)!;
  const texts: string[] = [];
  for (const word of words) {
    const text = read(word, box);
    if (text === undefined) return false;
    // Where something is read from or written to, and a variable's value.
    if ((/^(?:\d*|&)[<>]+$/.test(words[texts.length - 1] ?? "") || /^(?:[^'"\\<>]|'[^']*'|"(?:[^"\\]|\\[^])*"|\\[^])*[<>]|^\w+\+?=/.test(word)) && elsewhere(text, here, box)) return false;
    texts.push(text);
  }
  const allInStep = (from: number) => !texts.slice(from).some((text) => elsewhere(text, here, box));
  let i = 0;
  while (i < words.length) {
    const name = words[i++]!;
    // Only first in a pipeline is this the shell's own word, anywhere else it is a program.
    if (name === "time" && !piped && words.slice(0, i - 1).every(w => w === "time" || prefixes.has(w))) continue;
    if (prefixes.has(name) || copied.test(name) || /^[A-Za-z_]\w*=/.test(name)) continue;
    if (ends.has(name)) return !words[i] || words[i]!.startsWith("<");
    if (name === "[[") return allInStep(i);
    if (name === "for") return words[i + 1] === "in" && allInStep(i);
    if (!programs.has(name) || shells.has(name) || asks.has(name)) return false;
    const arg = words[i];
    if (words.includes("--version", i) || (arg === "-V" && !words[i + 1] && name !== "sort")) return false;
    if (!runs.has(name) && words.slice(i).some((word, k) => !isText(name, words, i + k, word) && elsewhere(texts[i + k]!, here, box))) return false;
    switch (name) {
      case "command":
        if (arg === "-v" || arg === "-V") return false;
        continue;
      case "env":
        // By itself it lists what it has.
        if (!words.slice(i).some((w) => !/^-|^\w+=/.test(w))) return false;
        continue;
      case "export":
      case "declare":
      case "typeset":
      case "readonly":
      case "set":
        return !!arg && arg !== "-p";
      case "cd":
      case "pushd":
        at[at.length - 1] = posix.resolve(here, texts[i] ?? HOME);
        return arg !== "-" && inStep(at.at(-1)!, box);
      case "curl":
        return !texts.slice(i).some((text) => /(?:^|[/@=])(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\])(?:[:/]|$)/i.test(text));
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
        if (["bisect", "rebase", "submodule", "version"].includes(words[i]!)) return false;
        return !arg || (/^[a-z][a-z0-9-]*$/.test(words[i] ?? "") && !hooked.has(words[i]!));
      case "bun":
      case "node":
      case "python":
      case "python3": {
        const python = name.startsWith("python");
        if (inline !== undefined && (!arg || arg === "-")) return plainScript(inline, python, here, box);
        if (!words[i + 1] || !(python ? arg === "-c" : /^(-e|-p|--eval|--print)$/.test(arg ?? ""))) return false;
        return !/^[^']*\$/.test(words[i + 1]!) && plainScript(words[i + 1]!.replace(/^(['"])([^]*)\1$/, "$2"), python, here, box);
      }
      default:
        return true;
    }
  }
  return true;
}

// ---- Whether the answer is the same in both places

const of = (names: string) => new Set(names.split(" "));
// Those that tell which programs there are, how the machine is or what else runs on it, those that work with the
// home's keys, and those that start what they are given.
const asks = of(
  "which which.debianutils type hash whereis compgen alias history ulimit popd dirs cpan corelist instmodsh prove pdb3 pdb3.12 pydoc3 pydoc3.12 python3.12 " +
    "ps ss top tload pgrep pkill pidwait pmap pwdx procan skill snice slabtop vmstat free uptime w who users last lastb lslogins pinky df findmnt mountpoint " +
    "nproc id whoami groups logname hostid hostname dnsdomainname domainname nisdomainname ypdomainname uname arch printenv dmesg lscpu lsmem lsblk lsns lsipc lslocks " +
    "ipcs ipcrm ipcmk nstat lnstat ctstat rtstat rdma routel wdctl " +
    "ssh slogin scp sftp ssh-add ssh-agent ssh-argv0 ssh-copy-id ssh-keygen ssh-keyscan " +
    "watch flock chrt taskset prlimit setpriv unshare nsenter setarch linux32 linux64 i386 x86_64 ionice choom runcon uclampset run-parts su",
);
// Those before the program that is asked for. Its own words are looked at when it is reached.
const runs = of("command env exec time nice nohup setsid stdbuf builtin timeout");
const speaks = of("echo printf tr basename dirname expr seq date sleep : true false");
const searches = of("grep egrep fgrep rgrep zgrep rg sed awk mawk jq");
const quotes = /^(?:-[a-zA-Z]*m|--message|-S|-G|--grep|--author|--format|--pretty)$/;

/** Whether this word is text to its program, whatever it looks like. */
function isText(name: string, words: string[], k: number, word: string): boolean {
  const before = words[k - 1]!;
  // The shell looks for the files that a pattern stands for.
  if (speaks.has(name)) return !/^[^'"]*[*?[]/.test(word) && !/^(?:\d*|&)[<>]+$/.test(before);
  if (searches.has(name)) {
    const first = words.findIndex((w, at) => at > words.indexOf(name) && !w.startsWith("-"));
    return before === "-e" || (k === first && !words.some((w) => /^(?:-\w*[ef]|--(?:regexp|file)\b.*)$/.test(w)));
  }
  switch (name) {
    case "cut":
    case "sort":
    case "paste":
      return /^-[dt]/.test(word) || /^-[dt]$/.test(before);
    case "git":
      return quotes.test(before) || /^(?:-[SGm]|--(?:message|grep|author|format|pretty)=)/.test(word);
    case "gh":
      return !/^(?:-F|-D|-O|--(?:body-file|notes-file|input|dir|output))$/.test(before) && !/^--(?:body-file|notes-file|input|dir|output)=/.test(word);
    case "bun":
    case "node":
    case "python":
    case "python3":
      return /^(?:-[cep]|--eval|--print)$/.test(before);
  }
  return false;
}

/** The variables whose value is in the command: every path in that is looked at there. */
function setIn(command: string): Set<string> {
  const names = [
    ...[...command.matchAll(/(?<![^\s;(&|{])([A-Za-z_]\w*)\+?=(?!["{$]*\1\b)/g), ...command.matchAll(/\b(?:for|printf -v)\s+(\w+)/g)].map((m) => m[1]!),
    ...[...command.matchAll(/\b(?:read|mapfile|readarray)\b([^\n;|&<]*)/g)].flatMap((m) => m[1]!.match(/\w+/g) ?? []),
  ];
  return new Set(["_", "PWD", ...names]);
}
// With one of these set, another program or folder is meant than the names say.
const moved = /(?<![^\s;(&|{])(?:PATH|HOME|TMPDIR|PWD|CDPATH|BASH_ENV|LD_\w*)\+?=/;

/** The text with its variables filled in: `$` stands for a value that the command itself makes. Undefined if one comes from
 * elsewhere. */
function expanded(text: string, box: Box): string | undefined {
  let known = true;
  const out = text.replace(/\$(?:\{[#!]?(\w+|[?!#$@*-])[^}]*\}|(\w+|[?!#$@*-]))/g, (_, braces?: string, plain?: string) => {
    const name = braces ?? plain!;
    if (name === "HOME") return HOME;
    if (name === "TMPDIR") return TMP;
    known &&= box.sets.has(name) || /^[^A-Za-z_]/.test(name);
    return "$";
  });
  return known ? out : undefined;
}

/** A word as its program gets it, as far as its text tells (`expanded`). */
function read(word: string, box: Box): string | undefined {
  let out = "";
  for (const [part, single, double] of word.replace(said, "${_}").matchAll(/'([^']*)'|"((?:[^"\\]|\\[^])*)"|\\[^]|[^'"\\]+/g)) {
    if (single !== undefined) out += single.replaceAll("$", "_");
    else if (double === undefined && part.startsWith("\\")) out += part[1] === "\n" ? "" : part[1];
    else {
      const text = expanded((double ?? part).replaceAll("\\$", "_"), box);
      if (text === undefined) return;
      if (double !== undefined) out += text;
      else {
        // The home, at the start of a word, of a value or of a redirect's file. `=~` alone compares.
        const known = text.replace(/([\w+]=|[:<>])~(?=\/|$)/g, `$1${HOME}`);
        out += /(?:^|[=:<>])$/.test(out) ? known.replace(/^~(?=\/|$)/, HOME).replace(/^~/, "/~") : known;
      }
    }
  }
  return out;
}
const said = /\$\(cat <<[ \t]*'(\w+)'\n(?:(?!\1\n).*\n)*\1\n\s*\)/g;

const devices = /^\/dev\/(?:null|stdin|stdout|stderr|zero|u?random|fd\/\d+)$/;
const inStep = (path: string, box: Box) => box.kept.some((folder) => path === folder || path.startsWith(`${folder}/`));

/** Whether the word names something outside the folders kept in step, or something with `..` that can't be told. A name
 * that another command of the same line printed is taken for one inside. */
function elsewhere(text: string, at: string, box: Box): boolean {
  if (/^[^/]*\w:\/\//.test(text) && !text.includes("file:")) return false;
  return text.replace(/^-[A-Za-z](?=[/.])/, "").split(/[=:,<>@{]/).some((path) => outside(path, at, box));
}

function outside(path: string, at: string, box: Box): boolean {
  const up = /(?:^|\/)\.\.(?:\/|$)/.test(path);
  if (up && `${at}${path}`.includes("$")) return true;
  return (up || path.startsWith("/")) && !devices.test(path) && !inStep(posix.resolve(at, path), box);
}

const modules = {
  js: of("fs fs/promises path util url crypto assert readline"),
  python: of("sys os os.path json re pathlib collections datetime math csv itertools functools textwrap hashlib base64 glob io string time random statistics difflib urllib.parse typing dataclasses ast html struct decimal fractions operator shutil"),
};
const beyond = {
  js: /\b(?:process(?!\.(?:argv|stdin|stdout|stderr|exit|exitCode)\b)|Bun(?!\.(?:file|write|stdin|stdout)\b)|os|child_process|fetch|WebSocket|eval|Function|globalThis|global|module|navigator)\b/,
  python: /\b(?:__import__|exec|eval|expanduser|(?<=\.)home\b|which|sys\.(?!argv|stdin|stdout|stderr|exit)|os\.(?!path|listdir|walk|makedirs|mkdir|remove|unlink|rename|replace|scandir|stat|sep|linesep|getcwd))/,
};

/** Whether a script given as text loads only what comes with its language, and asks nothing about the machine or a file
 * outside. */
function plainScript(text: string, python: boolean, at: string, box: Box): boolean {
  const kind = python ? "python" : "js";
  if (text === "$" || beyond[kind].test(text)) return false;
  for (const [all] of text.matchAll(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g)) {
    const string = all.slice(1, -1).replace(/^~/, "/~");
    // A comment or several lines of text aren't a path.
    if (!/^\/[/*]|\n/.test(string) && outside(string, at, box)) return false;
  }
  if (python) {
    return [...text.matchAll(/(?:^|[\n;:])\s*(?:import\s+([^\n;#]+)|from\s+(\S+)\s+import\b)/g)].every(([, names, from]) =>
      from ? from !== "sys" && from !== "os" && modules.python.has(from) : names!.split(",").every((name) => modules.python.has(name.trim().split(/\s/)[0]!)),
    );
  }
  const loads = [...text.matchAll(/\brequire\(\s*(['"`])([^'"`]+)\1\s*\)|\bimport\s*\(\s*(['"`])([^'"`]+)\3\s*\)|\bimport\s+(?:[\w*{}\s,$]{1,400}\sfrom\s*)?(['"])([^'"]+)\5/g)];
  if (loads.length !== (text.match(/\b(?:require|import)\b/g) ?? []).length) return false;
  return loads.every((m) => {
    const name = (m[2] ?? m[4] ?? m[6])!;
    return modules.js.has(name.replace(/^node:/, "")) || /^\.\.?\/.*\.json$/.test(name);
  });
}
