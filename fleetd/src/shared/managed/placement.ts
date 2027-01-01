// A command runs in the box only if its answer is the same in both places. What setup installed, the machine itself and
// every file outside the folders kept in step are the computer's, so a command that asks about one of those goes there,
// as does one that can't be read for sure.
import { posix } from "node:path";
import { HOME, keepsHome, TMP } from "./files.ts";

// Pick once, before running any of the command. The caller supplies the box's inventory (including shell builtins), what
// the driver found that differs in the box (`hooked`: git actions that would run a hook of this repo, `git` itself, or
// `links` where one on a path it names leads out of the folders kept in step), and the folder it runs in. A computer
// still holding the files wins.
export function commandPlace(
  command: string,
  programs: ReadonlySet<string>,
  hooked: ReadonlySet<string>,
  heavyRunning: boolean,
  cwd: string,
): "box" | "computer" {
  if (heavyRunning || hooked.has("links") || !command.trim() || command.includes("$'")) return "computer";
  return !moved.test(command) && allInStep(command, programs, hooked, cwd) ? "box" : "computer";
}

/** Every path that a command names, for the box to tell where its links lead. One that can't run there may name more. */
export function pathsNamed(command: string, programs: ReadonlySet<string>, cwd: string): string[] {
  const named = new Set<string>();
  allInStep(command, programs, new Set(), cwd, (path) => named.add(path));
  return [...named];
}

// An agent's home exists in both places, but its contents aren't kept in step. Only disregard a cd there for a
// single read with one explicit saved output. Check that read as usual, including its options, inventory and links.
function readFromHome(command: string): string | undefined {
  const match = /^[ \t]*cd[ \t]+(~|[\w/.-]+?)\/?[ \t]*&&[ \t]*(\w.*)$/.exec(command);
  if (!match || (match[1] !== "~" && match[1] !== HOME)) return;
  const read = match[2]!;
  const words = read.split(/[ \t]+/);
  if (!words.at(-1)) words.pop();
  const file = words.pop()!.replace(/^(['"])(\/.*)\1$/, "$2").replace(/^~\//, HOME + "/");
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(file)) return;
  if (!/^\/home\/fleetd\/\.claude\/projects\/(?:[\w.-]+\/){1,2}tool-results\/[\w.-]+$/.test(file) &&
      !/^\/tmp\/claude-\d+\/[\w.-]+\/[\w.-]+\/tasks\/[\w.-]+$/.test(file)) return;

  // No other operand, expansion, redirect or command. A search pattern may be quoted.
  const args = words.join(" ");
  if (/^(?:cat(?: -[AbenstETv]+)*|ls(?: -[alhtrS]+)*|wc(?: -[clmwL]+)*)(?: --)?$/.test(args)) return read;
  if (/^(?:head|tail)(?: (?:-[nc] ?[+-]?\d+|-\d+|-[qv]))*(?: --)?$/.test(args)) return read;
  const search = /^(?:(?:grep|egrep|fgrep|rg)(?: -(?:[cnEFhilowvqs]+|m ?\d+))*(?: --)?|sed(?: -[nE])?|jq(?: -r)?) /.exec(args);
  if (search && /^(?:[\w./][\w./-]*|'(?!-)[^']*'|"(?!-)[^"$`\\]*")$/.test(args.slice(search[0].length))) return read;
}

function allInStep(command: string, programs: ReadonlySet<string>, hooked: ReadonlySet<string>, cwd: string, names: Box["names"] = () => {}): boolean {
  const folders = kept(cwd);
  if (!folders.includes(HOME) && programs.has("cd")) command = readFromHome(command) ?? command;
  const box = { programs, hooked, cwd, kept: folders, sets: setIn(command), values: new Map([["PWD", new Set([cwd])], ["_top", new Set(folders.slice(2))]]), names };
  // Once to learn every value that it gives a variable, as what is read first can use one that stands further on.
  return inStep(cwd, box) && allFit(command, { ...box, names: () => {} }) && allFit(command, box);
}

/** The folders that the box has as they are, for one who works in `cwd`. */
export function kept(cwd: string): string[] {
  const own = keepsHome(cwd) ? HOME : /^\/home\/fleetd\/work\/[^/]+/.exec(cwd)?.[0];
  return [TMP, SAVED, ...(own ? [own] : [])];
}

/** Where Claude Code saves an output that is too long to show. Only the box is shown it, so what reads it needs no computer. */
const SAVED = `${HOME}/.claude/projects`;

/** What decides for every part of one command. `sets`: the variables it gives a value; `values`: those values, as far as
 * its text says them. `names` hears each path it names; a `*` there can stand for several. */
type Box = {
  programs: ReadonlySet<string>;
  hooked: ReadonlySet<string>;
  cwd: string;
  kept: string[];
  sets: ReadonlySet<string>;
  values: Map<string, Set<string>>;
  names(path: string): void;
};

function allFit(command: string, box: Box): boolean {
  // A substitution whose own commands all fit is a word with an unknown value, and so is arithmetic. Any other
  // stays, for the reading below to find.
  for (let before; before !== command;) {
    before = command;
    command = command.replace(substitution, (all, inner: string) => {
        // It runs in the folder the command is in by then: any that it goes to.
        const folders = [...box.values.get("PWD")!];
        if (!inner.trim() || folders.length > 8 || !folders.every((cwd) => allFit(inner, { ...box, cwd }))) return all;
        return all.startsWith("$") ? printed[inner.trim()] ?? "${_}" : "${_}";
      })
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

// Those that print a folder which is known.
const printed: Record<string, string> = { pwd: "${PWD}", "git rev-parse --show-toplevel": "${_top}" };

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
  if (name === "jq") return !/(?<![.\w])(?:env|import|include)\b|\$ENV/.test(script ?? "");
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
    const value = /^(\w+)(\+?)=([^]*)$/.exec(text);
    if (value) gives(box, value[1]!, value[2] ? "$" : value[3]!);
  }
  const rest = (from: number) => !texts.slice(from).some((text) => elsewhere(text, here, box) || text === "-v");
  let i = 0;
  while (i < words.length) {
    const name = words[i++]!;
    // Only first in a pipeline is this the shell's own word, anywhere else it is a program.
    if (name === "time" && !piped && words.slice(0, i - 1).every(w => w === "time" || prefixes.has(w))) continue;
    if (prefixes.has(name) || copied.test(name) || /^[A-Za-z_]\w*=/.test(name)) continue;
    if (ends.has(name)) return !words[i] || words[i]!.startsWith("<");
    if (name === "[[") return rest(i);
    if (name === "for") {
      for (const text of texts.slice(i + 2)) gives(box, words[i]!, text);
      return words[i + 1] === "in" && rest(i);
    }
    if (!programs.has(name) || shells.has(name) || asks.has(name)) return false;
    // As its program gets it: git runs the hooks of a `'commit'` too.
    const arg = texts[i];
    if (texts.includes("--version", i) || (arg === "-V" && !words[i + 1] && name !== "sort")) return false;
    if (!runs.has(name) && words.slice(i).some((word, k) => !isText(name, texts, i + k, words) && elsewhere(texts[i + k]!, here, box))) return false;
    if (texts.slice(i).some((text, k) => (text.startsWith("-") || (name === "tar" && !k)) && strays[name]?.test(text))) return false;
    switch (name) {
      case "command":
        if (arg === "-v" || arg === "-V") return false;
        continue;
      case "env":
        // By itself it lists what it has.
        if (!words.slice(i).some((w) => !/^-|^\w+=/.test(w))) return false;
        continue;
      case "declare":
      case "typeset":
        // Without a name they list what is set, and with -p they show it.
        return texts.slice(i).some((text) => /^\w/.test(text)) && !/^-\w*p/.test(arg!);
      case "export":
      case "readonly":
      case "set":
        return !!arg && arg !== "-p";
      case "cd":
      case "pushd":
        at[at.length - 1] = posix.resolve(here, texts[i] ?? HOME);
        gives(box, "PWD", at.at(-1)!);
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
        return !arg || (!hooked.has("git") && !hooked.has(texts[i]!) && sameGit(texts.slice(i)));
      case "gh":
        return !!arg && remote.has(arg) && !local.has(texts[i + 1] ?? "");
      case "bun":
      case "node":
      case "python":
      case "python3": {
        const python = name.startsWith("python");
        if (inline !== undefined && (!arg || arg === "-")) return plainScript(inline, python, here, box);
        if (!words[i + 1] || !(python ? arg === "-c" : /^(-e|-p|--eval|--print)$/.test(arg ?? ""))) return false;
        // One that the shell fills in can't be told.
        let filledIn = false;
        const script = words[i + 1]!.replace(/'([^']*)'|"((?:[^"\\]|\\[^])*)"|\\([^])|\$/g, (_, single?: string, double?: string, one?: string) => {
          filledIn ||= single === undefined && one === undefined && /^(?:[^\\$]|\\[^])*\$/.test(double ?? "$");
          return single ?? double?.replace(/\\(?:\n|([$`"\\]))/g, "$1") ?? one ?? "";
        });
        return !filledIn && plainScript(script, python, here, box);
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
    // The box's own system, its processes, what was installed there, and files that don't go along.
    "kill filan lsattr chattr mkfifo mknod addpart delpart partx resizepart chage chfn chsh expiry gpasswd passwd ischroot toe tic infocmp infotocap captoinfo " +
    "py3versions py3clean py3compile enc2xs h2ph h2xs libnetcfg xsubpp cpan5.38-x86_64-linux-gnu bashbug deb-systemd-helper deb-systemd-invoke scalar git-shell " +
    // It follows every link it meets.
    "zip " +
    "watch flock chrt taskset prlimit setpriv unshare nsenter setarch linux32 linux64 i386 x86_64 ionice choom runcon uclampset run-parts su",
);
// Options that follow the links a program meets itself, take names from inside a file, start a program, read the home's
// settings, or ask about the disk.
const links = /^(?:-\w*[LH]|--deref)/, sums = /^(?:-\w*c|--c)/, greps = /^(?:-\w*R|--deref)/;
const strays: Record<string, RegExp> = {
  ls: links, dir: links, vdir: links, cp: links, du: /^(?:-\w*[LHD]|--(?:deref|files0))/, diff: /^(?:-\w*r|--rec)/, wc: /^--files0/,
  grep: greps, egrep: greps, fgrep: greps, rgrep: greps, sort: /^--(?:files0|compress)/, split: /^--filter/, stat: /^(?:-\w*f|--file)/,
  tar: /^(?:-?\w*[TIFhP]|--(?:files-from|use-c|to-c|checkpoint-|deref|rsh|info-|new-|abs))/,
  curl: /^(?:-[#sSLfkvgijlNOqRIGa0-9]*[Kn]|--(?:config|netrc))/, test: /^-v$/, "[": /^-v$/,
  cksum: sums, md5sum: sums, b2sum: sums, sha1sum: sums, sha224sum: sums, sha256sum: sums, sha384sum: sums, sha512sum: sums, shasum: sums,
};

// What git does the same in both places: any other action, or option, can be an alias, start a program, or ask for the
// home's settings or keys, which are the computer's.
const actions = of(
  "add am apply archive blame branch cat-file check-attr check-ignore checkout cherry cherry-pick clean commit commit-tree config count-objects describe diff " +
    "diff-files diff-index diff-tree fetch for-each-ref format-patch grep hash-object log ls-files ls-remote ls-tree merge merge-base merge-tree mv name-rev notes " +
    "pull push range-diff read-tree reflog remote reset restore rev-list rev-parse revert rm shortlog show show-ref sparse-checkout stash status switch " +
    "symbolic-ref tag update-index update-ref whatchanged worktree write-tree",
);
const options = of(
  "3way abbrev abbrev-commit abbrev-ref abort absolute-git-dir add after all allow-empty allow-empty-message allow-unrelated-histories always amend ancestry-path " +
    "author autostash batch batch-check before binary bool boundary branch branches cached cc check cherry cherry-mark cherry-pick color color-words combined committer compact-summary contains continue " +
    "count date date-order decorate delete deleted depth detach diff-algorithm diff-filter directory dirstat dirty dry-run dst-prefix error-unmatch exact-match exclude exclude-standard exit-code extended-regexp ff ff-only " +
    "files-with-matches files-without-match filter find-copies find-copies-harder find-renames first-parent fixed-strings fixup follow force force-if-includes force-with-lease format " +
    "full-history full-index full-name function-context get get-all get-regexp git-common-dir git-dir git-path graph grep hard heads histogram ignore-all-space ignore-blank-lines " +
    "ignore-case ignore-cr-at-eol ignore-space-at-eol ignore-space-change ignore-submodules ignored include-untracked index inter-hunk-context invert-grep is-ancestor is-bare-repository is-inside-work-tree " +
    "is-shallow-repository keep keep-index left-only left-right line-number line-porcelain list local long mainline match max-count merge merge-base merged merges message minimal mixed modified name-only " +
    "name-status no-abbrev no-abbrev-commit no-color no-commit no-decorate no-detach no-edit no-ext-diff no-ff no-gpg-sign no-index no-merged no-merges no-notes " +
    "no-patch no-prefix no-rebase no-relative no-renames no-show-signature no-stat no-tags no-textconv no-track no-verify no-walk not notes numbered numstat oneline only-matching orphan others ours output " +
    "parents patch patience path-format perl-regexp pickaxe-all pickaxe-regex points-to porcelain prefix pretty prune quiet raw rebase refs relative remotes " +
    "replace-all reset-author reverse right-only set-upstream set-upstream-to short shortstat show-current show-prefix show-stash show-toplevel signoff simplify-merges since skip soft sort " +
    "source squash src-prefix staged stage stat stat-count stat-name-width stat-width stdin summary symbolic symbolic-full-name symref tags text theirs topo-order track trailer type unified unset unset-upstream " +
    "unshallow until untracked-files update verbose verify walk-reflogs word-diff word-diff-regex word-regexp worktree write-tree",
);

/** Whether it writes files as another commit, a stash or a patch has them. That can bring in the first attributes of a
 * repository, and what these name to write its files by is the computer's (Git LFS): the box would leave a file's pointer. */
function brings(action: string, args: string[]): boolean {
  const end = args.indexOf("--");
  const from = (end < 0 ? args : args.slice(0, end)).filter((arg) => (arg === "-" || !arg.startsWith("-")) && arg !== "." && arg !== "HEAD");
  switch (action) {
    case "stash":
      return /^(?:pop|apply|branch)$/.test(args[0] ?? "");
    case "worktree":
      return args[0] === "add";
    case "reset":
      return from.length > 0 && args.some((arg) => /^--(?:hard|merge|keep)$/.test(arg));
    case "restore":
      return args.some((arg) => /^(?:-[a-zA-Z]*s|--source)/.test(arg));
    case "checkout":
    case "switch":
      // A new branch where it is changes no file.
      return from.length > (args.some((arg) => /^-[bBcC]$/.test(arg)) ? 1 : 0);
  }
  return /^(?:am|apply|cherry-pick|merge|pull|read-tree|revert|sparse-checkout)$/.test(action);
}

function sameGit([action, ...args]: string[]): boolean {
  if (!actions.has(action!) || brings(action!, args) || (action === "config" && (args[0] !== "--local" || args.includes("-e")))) return false;
  const looks = /^(?:log|diff|show)$/.test(action!);
  return !args.some((arg, k) => {
    if (quotes.test(args[k - 1] ?? "") && !(looks && /%G/.test(arg))) return false;
    if (action === "tag" && arg === "--verify") return true;
    if (arg.startsWith("--")) return (arg !== "--" && !options.has(arg.slice(2).split("=")[0]!)) || /%G/.test(arg);
    // The keys that sign, the program that looks at a signature, and a program to page with.
    return /^-/.test(arg) && (/^-\w*O/.test(arg) || (!looks && /^-[a-zA-Z]*S/.test(arg)) || (action === "tag" && /^-[a-zA-Z]*[suv]/.test(arg)));
  });
}

// What gh asks GitHub, and not the home's settings; and those of them that work with a repository's files.
const remote = of("api cache gist issue label org pr project release repo ruleset run search secret variable workflow");
const local = of("checkout clone develop fork merge sync");

// Those before the program that is asked for. Its own words are looked at when it is reached.
const runs = of("command env exec time nice nohup setsid stdbuf builtin timeout");
const speaks = of("echo printf tr basename dirname expr seq date sleep : true false");
const searches = of("grep egrep fgrep rgrep zgrep rg sed awk mawk jq");
const quotes = /^(?:-[a-zA-Z]*m|--message|-S|-G|--grep|--author|--format|--pretty)$/;

/** Whether this word is text to its program, whatever it looks like. `raw`: the words as the shell gets them. */
function isText(name: string, words: string[], k: number, raw: string[]): boolean {
  const before = words[k - 1]!, word = raw[k]!;
  // The shell looks for the files that a pattern stands for.
  if (speaks.has(name)) return !/^[^'"]*[*?[]/.test(word) && !/^(?:\d*|&)[<>]+$/.test(raw[k - 1]!);
  if (searches.has(name)) {
    // Behind a `--` it can begin with a dash.
    const first = words.findIndex((w, at) => at > words.indexOf(name) && (!w.startsWith("-") || words[at - 1] === "--"));
    return before === "-e" || (k === first && !words.some((w) => /^(?:-\w*[ef]|--(?:regexp|file)\b.*|--files)$/.test(w)));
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
  return new Set(["_", "_top", "PWD", ...names]);
}
function gives(box: Box, name: string, value: string): void {
  box.values.set(name, (box.values.get(name) ?? new Set()).add(value));
}
// With one of these set, another program, folder or settings file is meant than the names say.
const moved = /(?<![^\s;(&|{])(?:PATH|HOME|TMPDIR|PWD|CDPATH|BASH_ENV|(?:LD|XDG|PYTHON|PERL)\w*|NODE_(?:PATH|OPTIONS)|BUN_\w*|CURL_HOME|RIPGREP_CONFIG_PATH|GH_CONFIG_DIR|GIT_(?!PAGER|TERMINAL_PROMPT|OPTIONAL_LOCKS|AUTHOR|COMMITTER)\w*)\+?=/;

/** The text with its variables filled in: `$` stands for a value that the command itself makes, with the variable's name and
 * a \0 behind it where that is all of its value. Undefined if one comes from elsewhere. */
function expanded(text: string, box: Box): string | undefined {
  let known = true;
  const out = text.replace(/\$(?:\{[#!]?(\w+|[?!#$@*-])[^}]*\}|(\w+|[?!#$@*-]))/g, (all, braces?: string, plain?: string) => {
    const name = braces ?? plain!;
    if (name === "HOME") return HOME;
    if (name === "TMPDIR") return TMP;
    known &&= box.sets.has(name) || /^[^A-Za-z_]/.test(name);
    return /^\w/.test(name) && (all === `$${name}` || all === `\${${name}}`) ? `$${name}\0` : "$";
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
  // A name right behind its option's letter.
  if (/^-[A-Za-z][^/]/.test(text) && !told(text.slice(2), at, box)) return true;
  if (/\{.*,/.test(text) && !told(text.replace(/\{[^{}]*\}/g, "*"), at, box)) return true;
  // Whole, and in parts: each of these characters can also be one of a name's own (`node_modules/@scope/name`).
  const bare = text.replace(/^-[A-Za-z](?=[/.])/, "");
  return [bare, ...bare.split(/[=:,<>{]/), ...bare.split(/[=:,<>@{]/)].some((path) => outside(path, at, box));
}

function outside(path: string, at: string, box: Box): boolean {
  const up = /(?:^|\/)\.\.(?:\/|$)/.test(path);
  if (up && `${at}${path}`.includes("$")) return true;
  if (devices.test(path)) return false;
  const full = posix.resolve(at, path);
  return ((up || path.startsWith("/")) && !inStep(full, box)) || !told(path, at, box);
}

/** Tells `names` of this path, once for each value that its variables can have. False when those are too many. */
function told(path: string, at: string, box: Box): boolean {
  // A folder that a variable names whole isn't below the one before.
  const folders = filled(at, box)?.map((one) => one.replace(/^.*\/(?=\/)/, ""));
  const paths = filled(path, box);
  if (!folders || !paths) return false;
  // A `..` stays, as behind a link it leads elsewhere than its text says.
  for (const folder of folders) for (const one of paths) box.names((one.startsWith("/") ? one : `${folder}/${one}`).replace(/\$(?:\{[^}]*\})?/g, "*"));
  return true;
}
/** The text with each value of its variables, `$` for one that can't be told. Undefined if those are too many. */
function filled(text: string, box: Box): string[] | undefined {
  let all = [text];
  for (let n = 0; n < 8 && all.some((one) => one.includes("\0")); n++) {
    all = [...new Set(all.flatMap((one) => {
      const [mark, name] = /\$(\w+)\0/.exec(one) ?? [];
      return mark ? [...box.values.get(name!) ?? "$"].map((value) => one.replace(mark, () => value)) : [one];
    }))];
    if (all.length > 64) return;
  }
  return all.map((one) => one.replace(/\$\w+\0/g, "$"));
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
