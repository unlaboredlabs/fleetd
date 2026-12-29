import type { Where } from "../vm/pair.ts";
import type { Ended } from "../../shared/managed/driver.ts";
import { constants } from "node:os";
import { GATEWAY_ENV } from "../../node/runner/antigravity_spec.ts";
import { FLEETD_IN_BOX } from "../vm/pair.ts";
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

// Ask inside the command box: paths and links from the repo must resolve only there.
export const checkHooks = `root=$(git rev-parse --show-toplevel) && cd "$root" || exit 1
dir=$(git rev-parse --git-path hooks) || exit 1
has() {
  action=$1
  shift
  for hook; do
    if test -x "$dir/$hook"; then echo "$action"; return; fi
  done
}
has commit pre-commit prepare-commit-msg commit-msg post-commit reference-transaction
has push pre-push reference-transaction
has merge pre-merge-commit prepare-commit-msg commit-msg post-merge reference-transaction`;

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

async function hooks(box: Box, cwd: string, command: string | undefined) {
  if (!command?.includes("git")) return [];
  // A different repository, or an overridden hooks path, needs the computer.
  if (/\bcd\b|\s-C|--git-dir|hooksPath|GIT_/i.test(command)) return;
  const argv = box.command.command(["/bin/sh", "-c", checkHooks], { cwd });
  const child = Bun.spawn(argv, { env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const result = await new Response(child.stdout).text();
  if (await child.exited === 0) return result.trim().split("\n").filter(Boolean);
}

export function handler(box: Box, program: Program, ops: Operations, refused: (paths: string[]) => void): Handle {
  return (shell, answer) => {
    const { argv, cwd, tty } = shell;
    const helper = program.helper?.(box, shell, answer);
    if (helper) return helper;
    const origin = program.command(argv);
    const epoch = ops.epoch;
    let closed = false;
    const start = async () => {
      const hooked = await hooks(box, cwd, origin.command);
      if (closed || ops.stopping || ops.epoch !== epoch || !box.program.alive()) {
        if (!closed) answer.exit(130);
        return;
      }
      // Never forward the program's model, proxy or messaging settings to a shell or the record.
      const env = Object.fromEntries(Object.entries(shell.env).filter(([name]) =>
        !/^(?:CLAUDE|ANTHROPIC|OPENAI|CODEX|OPENCODE|XAI_|GROK_|CURSOR_|GEMINI_API_KEY$|GOOGLE_GEMINI_BASE_URL$|AGY_|FLEETD|HOME$|PATH$|SHELL$|(?:https?|all|no)_proxy$)/i.test(name)));
      // Only the configured gateway needs the other servers. Never inherit its
      // configuration in an ordinary shell, even one whose command mentions the gateway.
      if (argv.length === 6 && argv[0] === "/bin/sh" && argv[1] === "-c" && argv[2] === 'exec "$@"' &&
          argv[3] === "tool-server" && argv[4] === FLEETD_IN_BOX && argv[5] === "mcp-gateway" && shell.env[GATEWAY_ENV]) {
        env[GATEWAY_ENV] = shell.env[GATEWAY_ENV];
      }
      return ops.begin({ ...origin, hooked, argv, cwd, tty, env, secrets: [], input: true, merge: !!tty },
        (fd, bytes) => { if (!closed) fd === 1 ? answer.out(bytes) : answer.err(bytes); });
    };
    const begun = start().catch(() => { if (!closed) answer.exit(125); });
    void begun.then(async pipe => {
      if (!pipe) return;
      const end = await pipe.end;
      if (end.result.how === "not run") refused(end.refused ?? []);
      if (!closed) finish(answer, end);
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

function finish(shell: Answer, { result, limit, over, refused }: Ended) {
  const say = (text: string) => shell.err(Buffer.from(text + "\n"));
  if (limit === "memory") say("Memory limit reached. Run the command on the computer by saving it as a script and running the file.");
  for (const { path } of over ?? []) say(`Full output saved at ${path}`);
  switch (result.how) {
    case "exit": return shell.exit(result.code);
    case "signal": return shell.exit(128 + (constants.signals[result.signal as NodeJS.Signals] ?? 1));
    case "not run":
      say(`Command not run: ${result.why} ${(refused ?? []).join(", ")}`);
      break;
    case "unknown": say("Command outcome unknown, not run again. Check what changed first.");
  }
  shell.exit(1);
}
