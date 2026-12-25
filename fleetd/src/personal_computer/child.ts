// Pure-Node child process entrypoint for a person's own computer ("Let bots use this computer").
// Spawned as a child of the desktop app (Electron `utilityProcess.fork`, Node/Bun `fork`, or piped stdio JSONL),
// NEVER as a background service: starts when the switch is on, dies with the app however the app ends
// (quit, crash, or `kill -9`), and kills every command + detached descendant before exiting.
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import type { PcAppToChild, PcChildToApp } from "../shared/personal_computer_link.ts";
import { PersonalComputerClient, type PcWebSocketCtor } from "./client.ts";

export { PersonalComputerClient, type PcWebSocketCtor, type PcWebSocketLike } from "./client.ts";
export { generatePersonalComputerKey, signPersonalComputerMessage, readPendingRevokes, addPendingRevoke, clearPendingRevoke } from "./key.ts";
export { resolveHomePath, killRunTree, findRunPids, killClientRuns, findClientPids, PC_RUN_ENV_KEY, PC_CLIENT_ENV_KEY } from "./exec.ts";
export { MacScreenController, ProcessMacScreenTransport, resolveMacScreenHelperPath } from "./mac_screen.ts";

type ElectronParentPort = {
  on(event: string, listener: (...args: unknown[]) => void): void;
  postMessage(message: unknown): void;
  start?: () => void;
};

function getElectronParentPort(): ElectronParentPort | undefined {
  return (process as unknown as { parentPort?: ElectronParentPort }).parentPort;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export type RunPersonalComputerChildOptions = {
  /** WebSocket constructor (e.g. `ws` in Electron so upgrade-proof headers are sent). Defaults to globalThis.WebSocket. */
  WebSocket?: PcWebSocketCtor;
  homeDir?: string;
  /** How often to poll `parentPid` liveness (ms). Default 250ms. */
  parentPollMs?: number;
};

/**
 * Starts the personal-computer child IPC loop.
 * Supports Electron `utilityProcess.fork` (`process.parentPort`), Node/Bun `child_process.fork` (`process.send`),
 * and line-delimited JSON over stdin/stdout (used by tests and non-IPC launchers).
 */
export function runPersonalComputerChild(opts: RunPersonalComputerChildOptions = {}): void {
  const parentPort = getElectronParentPort();
  const hasNodeIpc = !parentPort && typeof process.send === "function";

  const emit = (msg: PcChildToApp): void => {
    try {
      if (parentPort) {
        parentPort.postMessage(msg);
      } else if (hasNodeIpc) {
        process.send?.(msg);
      } else {
        process.stdout.write(`${JSON.stringify(msg)}\n`);
      }
    } catch {
      // Parent channel is already closed.
    }
  };

  let client: PersonalComputerClient | undefined;
  let parentWatchTimer: ReturnType<typeof setInterval> | undefined;
  let exiting = false;

  const stopAndExit = async (revoke: boolean): Promise<void> => {
    if (exiting) return;
    exiting = true;
    if (parentWatchTimer) {
      clearInterval(parentWatchTimer);
      parentWatchTimer = undefined;
    }
    try {
      if (client) await client.shutdown(revoke);
    } catch {}
    process.exit(0);
  };

  const watchParent = (parentPid: number): void => {
    if (parentWatchTimer) clearInterval(parentWatchTimer);
    if (!Number.isInteger(parentPid) || parentPid <= 1) return;
    const initialPpid = process.ppid;
    const pollMs = Math.max(50, opts.parentPollMs ?? 250);
    parentWatchTimer = setInterval(() => {
      if (exiting) return;
      // Parent died if `kill(parentPid, 0)` fails with ESRCH, OR if we were reparented away from our parent.
      const dead = !isPidAlive(parentPid) || (initialPpid === parentPid && process.ppid !== parentPid);
      if (dead) {
        void stopAndExit(false);
      }
    }, pollMs);
    parentWatchTimer.unref?.();
  };

  const onMessage = (raw: unknown): void => {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as PcAppToChild;
    switch (msg.t) {
      case "start": {
        if (!msg.config) return;
        const previous = client;
        if (previous) void previous.shutdown(false);
        watchParent(msg.config.parentPid);
        client = new PersonalComputerClient(msg.config, {
          ...(opts.WebSocket !== undefined ? { WebSocket: opts.WebSocket } : {}),
          ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
          onState: (state) => emit({ t: "state", ...state }),
          onRevoked: (reason) => {
            emit({ t: "revoked", reason });
            void stopAndExit(false);
          },
          onMayRemain: (botTitle) => emit({ t: "may_remain", botTitle }),
          onPermissionNeeded: (info) => emit({ t: "permission_needed", ...info }),
        });
        client.start();
        return;
      }
      case "stop_work": {
        if (client) void client.stopWork(msg.runId);
        return;
      }
      case "shutdown": {
        void stopAndExit(msg.revoke === true);
        return;
      }
    }
  };

  // Belt-and-suspenders parent-death handling for every signal & channel close.
  process.once("SIGTERM", () => void stopAndExit(false));
  process.once("SIGINT", () => void stopAndExit(false));

  if (parentPort) {
    parentPort.on("message", (event: unknown) => {
      const data = event && typeof event === "object" && "data" in event ? (event as { data: unknown }).data : event;
      onMessage(data);
    });
    parentPort.on("close", () => void stopAndExit(false));
    parentPort.start?.();
  } else if (hasNodeIpc) {
    process.on("message", (msg: unknown) => onMessage(msg));
    process.on("disconnect", () => void stopAndExit(false));
  } else {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        onMessage(JSON.parse(trimmed));
      } catch {
        // Ignore malformed lines.
      }
    });
    rl.on("close", () => void stopAndExit(false));
    process.stdin.on("end", () => void stopAndExit(false));
  }

  emit({ t: "ready" });
}

// Direct execution support (e.g. `bun run fleetd/src/personal_computer/child.ts` or `node ...`).
// Guarded by `/child.(c|m)?(j|t)s` so Vite-bundled Electron entries (`personalComputerChild.js`) don't auto-start twice.
const entryHref = process.argv[1] ? pathToFileURL(process.argv[1]).href : undefined;
if (entryHref && import.meta.url === entryHref && /\/child\.[cm]?[jt]s$/u.test(entryHref)) {
  runPersonalComputerChild();
}
