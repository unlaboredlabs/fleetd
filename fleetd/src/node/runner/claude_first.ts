// Claude Code put on a machine the first time one of its sessions needs it. A machine joins with only what its
// workspace's models need (cli/setup/wizard.ts): one whose workspace connected only OpenAI or Google has no Claude
// Code. When Claude is connected later, its first Claude session installs it here with Anthropic's own installer, at
// the version fleetd is tested with, while the chat shows "Installing Claude Code" (sessions/index.ts) — never a
// command for the person to copy. Antigravity and Codex install themselves the same way (antigravity.ts, codex_install.ts).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { notingClaude } from "../../shared/installed.ts";
import { headUtf16, homeDir } from "../util.ts";
import { TESTED } from "./claude_pins.ts";

/** Where Anthropic's installer puts the `claude` launcher. */
export const installedClaude = (home = homeDir()) => join(home, ".local", "bin", "claude");

/** The claude that runs here: `bin` (the node's: a path, or a bare `claude` looked up on PATH), else the one the
 * installer put in place since; undefined when there is none. */
export function claudeAt(bin: string, home = homeDir()): string | undefined {
  if (bin.includes("/")) {
    if (existsSync(bin)) return bin;
  } else {
    const onPath = Bun.which(bin);
    if (onPath !== null) return onPath;
  }
  const local = installedClaude(home);
  return existsSync(local) ? local : undefined;
}

/** Whether this node can install Claude Code itself: Anthropic's installer runs on Linux and macOS, through curl and
 * bash. A stand-in claude a test or a person named (FLEETD_CLAUDE_BIN) is never replaced. */
export const installsItself = () =>
  (process.platform === "linux" || process.platform === "darwin") &&
  process.env.FLEETD_CLAUDE_BIN === undefined &&
  Bun.which("curl") !== null &&
  Bun.which("bash") !== null;

export type Installer = (version: string) => Promise<{ ok: boolean; said: string }>;

/** Anthropic's installer at `version`; its last lines when it fails. */
export const realInstaller: Installer = async (version) => {
  const installed = notingClaude();
  const run = Bun.spawn(["bash", "-c", `curl -fsSL https://claude.ai/install.sh | bash -s ${version}`], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  if (code === 0) installed();
  return { ok: code === 0, said: `${out}\n${err}`.trim().split("\n").slice(-2).join(" ") };
};

const INSTALL_AGAIN = "check that this machine reaches https://claude.ai and has free disk space, then try again";

/** Why this node can't install Claude Code itself, in a person's words: its system lacks what the installer runs on. */
export const cantInstall = () => {
  const missing = ["curl", "bash"].filter((program) => Bun.which(program) === null).join(" and ");
  return `Claude Code isn't installed on this machine, and fleetd can't install it without ${missing}. Fix: install ${missing} there, then try again`;
};

let running: Promise<string> | undefined;

/**
 * The claude a session starts: `bin` when it is there, else Claude Code installed now (one install at a time, however
 * many sessions wait on it). Throws, in a person's words, when it can't be.
 */
export function ensureClaude(bin: string, install: Installer = realInstaller, home = homeDir()): Promise<string> {
  const found = claudeAt(bin, home);
  if (found !== undefined) return Promise.resolve(found);
  running ??= (async () => {
    try {
      const done = await install(TESTED);
      const target = installedClaude(home);
      if (!done.ok || !existsSync(target)) {
        // Short, as a node's answer is cut at 500 characters (actions/index.ts): the fix has to fit behind it.
        const why = headUtf16(done.said, 250).replace(/\.+$/, "");
        throw new Error(`Claude Code isn't installed on this machine and fleetd couldn't install it${why === "" ? "" : `: ${why}`}. Fix: ${INSTALL_AGAIN}`);
      }
      return target;
    } finally {
      running = undefined;
    }
  })();
  return running;
}
