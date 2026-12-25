// Setup's last word on agents' browsers on this machine. The node installs Chrome by itself once it runs; this waits
// for what the node saw (node/browser/health.ts) and claims a browser only when one started. Where Chrome lacks the
// system's libraries, it offers to run the one command that adds them, or leaves it with the person.
import { type BrowserHealth, readHealth } from "../../node/browser/health.ts";
import type { Checklist } from "./checklist.ts";

export type BrowserStepDeps = {
  health: () => BrowserHealth | undefined;
  /** Whether this user may run the command: root, or one with sudo. */
  mayFix: () => boolean;
  /** Runs the command at the terminal, where sudo may ask for a password. */
  run: (command: string) => boolean;
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
};

const TITLE = "Agents' browser";
/** How long setup waits for a node that hasn't said anything, for an install, and for Chrome once its libraries came
 * (the node tries it again every 15 s). */
const SILENT_MS = 15_000;
const INSTALL_MS = 180_000;
const AGAIN_MS = 45_000;

function out(argv: string[]): string | undefined {
  try {
    const r = Bun.spawnSync(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    return r.exitCode === 0 ? r.stdout.toString() : undefined;
  } catch {
    return undefined;
  }
}

const real = (nodeHome: string): BrowserStepDeps => ({
  health: () => readHealth(nodeHome),
  mayFix: () => process.getuid?.() === 0 || out(["sudo", "-n", "true"]) !== undefined || /\b(sudo|wheel|admin)\b/.test(out(["id", "-nG"]) ?? ""),
  run: (command) => {
    try {
      return Bun.spawnSync(["/bin/sh", "-c", command], { stdio: ["inherit", "inherit", "inherit"] }).exitCode === 0;
    } catch {
      return false;
    }
  },
  sleep: Bun.sleep,
  now: Date.now,
});

export async function browserStep(list: Checklist, nodeHome: string, offer: (prompt: string) => Promise<boolean>, deps = real(nodeHome)): Promise<void> {
  /** The health once `settled`, or as it is when the wait is over. */
  const wait = async (settled: (h: BrowserHealth) => boolean, ms: number): Promise<BrowserHealth | undefined> => {
    const since = deps.now();
    for (;;) {
      const health = deps.health();
      if (health && settled(health)) return health;
      if (deps.now() - since >= (health ? ms : Math.min(ms, SILENT_MS))) return health;
      if (health) list.progress(health.detail);
      await deps.sleep(500);
    }
  };
  list.start("Waiting for agents' browser", true);
  let health = await wait((h) => h.state === "ready" || h.state === "failed", INSTALL_MS);
  if (health?.state === "failed" && health.fix && deps.mayFix() && (await offer("Install the libraries Chrome needs, so agents here can use a browser?"))) {
    if (deps.run(health.fix)) {
      list.start("Starting agents' browser", true);
      health = await wait((h) => h.state === "ready", AGAIN_MS);
    }
  }
  const where = "this machine's page in the app says when it works, or why not";
  if (!health) list.skipped(TITLE, `not checked: fleetd isn't running agents on this machine yet; ${where}`);
  else if (health.state === "ready") list.done(TITLE, "works: Chrome starts on this machine");
  else if (health.state !== "failed") list.skipped(TITLE, `still installing in the background; ${where}`);
  else if (health.fix) {
    list.stopSpinner();
    list.todo(TITLE, health.detail, "add the libraries agents' browser needs", health.fix);
  } else list.warn(TITLE, health.detail);
}
