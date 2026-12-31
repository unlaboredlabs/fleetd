import type { Where } from "../vm/pair.ts";
import type { Ended } from "../../shared/managed/driver.ts";
import { constants } from "node:os";
import { GATEWAY_ENV } from "../../node/runner/antigravity_spec.ts";
import { BOX_ENV, FLEETD_IN_BOX, HOME_IN_BOX } from "../vm/pair.ts";
import { COMMAND_BUILTINS, COMMAND_PROGRAMS } from "../vm/programs.ts";
import { kept, pathsNamed } from "../../shared/managed/placement.ts";
import { GATE_DIR, gateFiles, HOT_HOOKS, TASK_TRAILER, TRAILER_DIR, trailerFiles } from "../../node/worktree/hook_scripts.ts";
import type { Operations } from "./operations.ts";
import type { Program } from "./program.ts";

/** One invocation of the stand-in shell. */
interface Shell {
  exe: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  tty?: { cols: number; rows: number };
}

interface Answer {
  grok?(): void;
  out(data: Uint8Array): void;
  err(data: Uint8Array): void;
  exit(code: number): void;
}

export type Handle = (shell: Shell, answer: Answer) => {
  input(bytes: Uint8Array): Promise<void>;
  end(): void;
  signal(number: number): void;
  resize(rows: number, cols: number): void;
  closed(): void;
};

// Ask inside the command box: paths and links from the repo must resolve only there. `seen`: there are hooks git runs
// itself, `beneath`: ones that fleetd's hooks of a writer's repo pass on to. The rest is what shows them to be
// fleetd's (`repoHooks`).
export const checkHooks = `root=$(git rev-parse --show-toplevel) && cd "$root" || exit 1
dir=$(git rev-parse --git-path hooks) && at=$(git rev-parse --absolute-git-dir) || exit 1
any() {
  for hook in "$dir"/*; do
    case $hook in *.sample) continue ;; esac
    if test -f "$hook" && test -x "$hook"; then echo "$1"; return; fi
  done
}
any seen
if [ "$dir" = "$at/${TRAILER_DIR}" ]; then
  echo "at $at"
  sed -n "s/.*'${TASK_TRAILER}: \\(T[0-9]*\\)'.*/task \\1/p" "$dir/prepare-commit-msg"
  sha256sum "$dir"/* "$at/${GATE_DIR}"/hooks/* "$at/${GATE_DIR}/config" || echo changed
  dir=$(git config --includes --type=path --local core.hooksPath ||
    git config --includes --type=path --global core.hooksPath ||
    git config --includes --type=path --system core.hooksPath) || dir="$(git rev-parse --git-common-dir)/hooks"
  any beneath
fi`;

/**
 * The git actions that would run the repo's own hooks, from what `checkHooks` said: none, or, where it has any,
 * undefined for every one that runs hooks. fleetd's hooks only pass on to the repo's, so where each file of both
 * folders is word for word fleetd's, those beneath count. The repo's code can write there too: with one other or
 * changed file, those git sees count.
 */
export function repoHooks(said: string): [] | undefined {
  const lines = said.trim().split("\n");
  const named = (which: string) => lines.find(l => l.startsWith(`${which} `))?.slice(which.length + 1);
  const [at, task] = [named("at"), named("task")];
  let which = "seen";
  if (at && task) {
    const gate = gateFiles(at, HOT_HOOKS);
    const ours = new Set([...trailerFiles(at, task, HOT_HOOKS).files, ...gate.files, gate.config]
      .map(f => `${new Bun.CryptoHasher("sha256").update(f.text).digest("hex")}  ${f.path}`));
    if (lines.every(l => /^(?:seen$|beneath$|at |task )/.test(l) || ours.has(l))) which = "beneath";
  }
  return lines.includes(which) ? undefined : [];
}

export type Box = {
  files: { private: string };
  doors: { commands: string; model: string; upstream: string; served?: string };
  program: {
    alive(): boolean;
    command(argv: string[], options: Where): string[];
  };
  command: {
    command(argv: string[], options: { cwd: string }): string[];
  };
};

// Where each path leads, in lines: a pattern can stand for several. One that can't be told leads out.
const checkLinks = `IFS=
for path do realpath -m -- $path || echo /; done`;

// What drives the files of each folder's repository: a filter's program, and the settings of its own for a diff or a
// merge, are what setup put on the computer (Git LFS).
const checkDrivers = `for dir do (
  cd "$dir" && cd "$(git rev-parse --show-toplevel)" || exit
  git ls-files -zco --exclude-standard -- ":(glob)**/.gitattributes" | xargs -0r cat --
  cat .gitattributes "$(git rev-parse --git-path info/attributes)"
) 2>/dev/null; done | grep -oE "(filter|diff|merge)=[^[:space:]]+" | sort -u`;
const gits = /^(?:diff=(?:ada|bash|bibtex|cpp|csharp|css|dts|elixir|fortran|fountain|golang|html|java|kotlin|markdown|matlab|objc|pascal|perl|php|python|ruby|rust|scheme|tex)|merge=(?:text|binary|union))$/;

/** What of this command answers differently in the box, from what is asked there: see `commandPlace`. Undefined when the
 * repository's hooks can't be told. */
export async function differs(box: Pick<Box, "command">, cwd: string, command: string | undefined): Promise<string[] | undefined> {
  if (!command) return [];
  const ask = async (script: string, args: string[] = []) => {
    const child = Bun.spawn(box.command.command(["/bin/sh", "-c", script, "sh", ...args], { cwd }), { env: BOX_ENV, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const said = await new Response(child.stdout).text();
    return { said, ok: await child.exited === 0 };
  };
  const git = command.includes("git");
  const named = pathsNamed(command, programs, cwd);
  // More than a program can be given counts as leading out.
  const out = ["links"];
  if (named.join().length > 100_000) return out;
  // A different repository, an overridden hooks path, or hooks this command may write itself, needs the computer.
  const other = /\bcd\b|\s-C|--git-dir|hooks|GIT_/i.test(command);
  const [links, drivers, hooks] = await Promise.all([
    named.length ? ask(checkLinks, named) : undefined,
    git ? ask(checkDrivers, [cwd, ...(other ? named : [])]) : undefined,
    git && !other ? ask(checkHooks) : undefined,
  ]);
  const inside = kept(cwd);
  if (links && !(links.ok && links.said.trim().split("\n").every((path) => /^\/dev\//.test(path) || inside.some((folder) => path === folder || path.startsWith(`${folder}/`))))) return out;
  // An attribute counts from when it is written, so one that this command writes does too.
  if (/gitattributes|info\/attributes/.test(command) || drivers?.said.trim().split("\n").some((one) => one && !gits.test(one))) return ["git"];
  if (!git) return [];
  return hooks?.ok ? repoHooks(hooks.said) : undefined;
}
const programs = new Set([...COMMAND_PROGRAMS, ...COMMAND_BUILTINS]);

export function handler(box: Box, program: Program, ops: Operations, refused: (paths: string[]) => void): Handle {
  return (shell, answer) => {
    const { argv, cwd, tty } = shell;
    const helper = program.helper?.(box, shell, answer);
    if (helper) return helper;
    const origin = program.command(argv);
    const epoch = ops.epoch;
    let closed = false;
    let timedOut = false;
    const start = async () => {
      const hooked = await differs(box, cwd, origin.command);
      if (closed || ops.stopping || ops.epoch !== epoch || !box.program.alive()) {
        if (!closed) answer.exit(130);
        return;
      }
      // Never forward the program's model, proxy or messaging settings to a shell or the record. The names by which a
      // tool knows that an agent runs it are no settings: `bun test`, for one, prints only the failures then.
      const env = Object.fromEntries(Object.entries(shell.env).filter(([name]) =>
        !/^(?!(?:CLAUDECODE|CODEX_CI|CODEX_THREAD_ID|OPENCODE)$)(?:CLAUDE|ANTHROPIC|OPENAI|CODEX|OPENCODE|XAI_|GROK_|CURSOR_|GEMINI_API_KEY$|GOOGLE_GEMINI_BASE_URL$|AGY_|FLEETD|HOME$|PATH$|SHELL$|(?:https?|all|no)_proxy$)/i.test(name)));
      // Only the configured gateway needs the other servers. Never inherit its
      // configuration in an ordinary shell, even one whose command mentions the gateway.
      if (argv[0] === "/bin/sh" && argv[1] === "-c" && argv[2] === 'exec "$@"' && argv[3] === "tool-server") {
        env.FLEETD_MONITOR_SOCK = `${HOME_IN_BOX}/.fleetd/node/monitor.sock`;
        if (argv.length === 6 && argv[4] === FLEETD_IN_BOX && argv[5] === "mcp-gateway" && shell.env[GATEWAY_ENV]) {
          env[GATEWAY_ENV] = shell.env[GATEWAY_ENV];
        }
      }
      return ops.begin({ ...origin, hooked, argv, cwd, tty, env, secrets: [], input: true, merge: !!tty },
        (fd, bytes) => { if (!closed) fd === 1 ? answer.out(bytes) : answer.err(bytes); });
    };
    const begun = start().catch(() => { if (!closed) answer.exit(125); });
    void begun.then(async pipe => {
      if (!pipe) return;
      const end = await pipe.end;
      if (end.result.how === "not run") refused(end.refused ?? []);
      if (!closed && timedOut && end.result.how === "not run" && /^stopped before it began\.?$/i.test(end.result.why)) {
        answer.err(Buffer.from("The command did not run because its computer was still waking. Try again.\n"));
        answer.exit(125);
      } else if (!closed) finish(answer, end, program.refusalMark);
    });
    // EOF can arrive while a hook lookup or the last input acknowledgement is pending.
    let writes = Promise.resolve();
    const write = (bytes: Uint8Array, last = false) => writes = writes.then(async () => {
      const pipe = await begun;
      if (pipe) await pipe.write(bytes, last);
    });
    return {
      input: bytes => write(bytes),
      end: () => write(new Uint8Array(), true),
      async signal(number) {
        const name = Object.entries(constants.signals).find(([, n]) => n === number)?.[0];
        const pipe = await begun;
        if (name === "SIGTERM") timedOut = true;
        if (name && pipe) pipe.signal(name);
      },
      async resize(rows, cols) { const pipe = await begun; if (pipe) pipe.resize(cols, rows); },
      async closed() {
        closed = true;
        // A dying box closes every socket too. Leave those operations for recovery.
        await Bun.sleep(50);
        const pipe = await begun;
        if (pipe && box.program.alive()) pipe.signal("SIGKILL");
      },
    };
  };
}

function finish(shell: Answer, { result, limit, over, refused }: Ended, refusalMark = "") {
  const say = (text: string) => shell.err(Buffer.from(text + "\n"));
  if (limit === "memory") say("Memory limit reached. Run the command on the computer by saving it as a script and running the file.");
  for (const { path } of over ?? []) say(`Full output saved at ${path}`);
  switch (result.how) {
    case "exit": return shell.exit(result.code);
    case "signal": return shell.exit(128 + (constants.signals[result.signal as NodeJS.Signals] ?? 1));
    case "not run":
      say(`${refusalMark}Command not run: ${result.why} ${(refused ?? []).join(", ")}`);
      // Claude Code treats exit 1 from grep as a successful search with no matches.
      return shell.exit(125);
    case "unknown": say("Command outcome unknown, not run again. Check what changed first.");
  }
  shell.exit(1);
}
