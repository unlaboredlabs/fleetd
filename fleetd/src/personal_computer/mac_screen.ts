// Computer-side macOS screen and app controller for "Let bots use this computer".
// Pure Node.js (no bun:ffi) so it runs inside Electron's utilityProcess child as well as Bun tests.
// Lazily spawns `fleetd-mac-screen` (shipped in `fleetd.app/Contents/Helpers/fleetd-mac-screen`) only when
// screen/app control is actually requested; commands and files never spawn it or trigger macOS permissions.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  PC_REFUSE,
  pcMissingPermissionMessage,
  type PcMacPermission,
  type PersonalComputerPlatform,
  type PersonalComputerScreenAction,
} from "../shared/personal_computer.ts";
import type { PcClientFrame, PcHubFrame } from "../shared/personal_computer_link.ts";

export type PcScreenHubFrame = Extract<
  PcHubFrame,
  { t: "pc_screenshot" | "pc_screen_tree" | "pc_screen_act" | "pc_screen_input" }
>;

export type PcScreenClientFrame = Extract<
  PcClientFrame,
  { t: "pc_screenshot_result" | "pc_screen_tree_result" | "pc_screen_act_result" | "pc_screen_input_result" }
>;

export type MacScreenHelperRequest = Record<string, unknown> & { id: string; cmd: string };
export type MacScreenHelperResponse = Record<string, unknown> & { id?: string; ok?: boolean };

/** Pluggable helper transport (real spawned `fleetd-mac-screen` in production, in-memory stub in unit tests). */
export interface MacScreenTransport {
  send(req: MacScreenHelperRequest, timeoutMs: number): Promise<MacScreenHelperResponse>;
  /** Stops any in-flight command and guarantees all held mouse buttons and keyboard keys are released. */
  releaseAndReset(inFlight: boolean): Promise<{ releasedButtons: number; releasedKeys: number }>;
  close(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 20_000;

/** Locates `fleetd-mac-screen` inside a packaged `fleetd.app` or via explicit override/env. */
export function resolveMacScreenHelperPath(configured?: string): string | undefined {
  const candidates: string[] = [];
  if (configured) candidates.push(configured);
  if (process.env.FLEETD_MAC_SCREEN_HELPER) candidates.push(process.env.FLEETD_MAC_SCREEN_HELPER);
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resPath === "string" && resPath) {
    // Packaged macOS bundle: <App>/Contents/Resources -> <App>/Contents/Helpers/fleetd-mac-screen
    candidates.push(join(dirname(resPath), "Helpers", "fleetd-mac-screen"));
    candidates.push(join(resPath, "fleetd-mac-screen"));
  }
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** Real NDJSON stdio transport wrapping the universal `fleetd-mac-screen` executable. */
export class ProcessMacScreenTransport implements MacScreenTransport {
  private readonly helperPath: string;
  private proc: ChildProcess | null = null;
  private buf = "";
  private pending = new Map<
    string,
    {
      resolve: (res: MacScreenHelperResponse) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(helperPath: string) {
    this.helperPath = helperPath;
  }

  private ensureProc(): ChildProcess {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc;
    const child = spawn(this.helperPath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = child;
    this.buf = "";

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.buf += chunk;
      for (;;) {
        const idx = this.buf.indexOf("\n");
        if (idx < 0) break;
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let parsed: MacScreenHelperResponse;
        try {
          parsed = JSON.parse(line) as MacScreenHelperResponse;
        } catch {
          continue;
        }
        const id = typeof parsed.id === "string" ? parsed.id : undefined;
        if (id) {
          const entry = this.pending.get(id);
          if (entry) {
            this.pending.delete(id);
            clearTimeout(entry.timer);
            entry.resolve(parsed);
          }
        }
      }
    });

    const onEnd = (why: string) => {
      if (this.proc === child) this.proc = null;
      for (const [id, entry] of this.pending) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(new Error(why));
      }
    };

    child.on("error", (err) => onEnd(`Mac screen helper failed: ${err.message}`));
    child.on("exit", (code, signal) => {
      onEnd(`Mac screen helper exited (${signal ?? code ?? "closed"}).`);
    });
    return child;
  }

  send(req: MacScreenHelperRequest, timeoutMs: number): Promise<MacScreenHelperResponse> {
    const child = this.ensureProc();
    if (!child.stdin || !child.stdin.writable) {
      return Promise.reject(new Error("Mac screen helper stdin is closed."));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(req.id);
        reject(new Error("Timed out waiting for the Mac screen helper."));
      }, timeoutMs);
      this.pending.set(req.id, { resolve, reject, timer });
      child.stdin!.write(`${JSON.stringify(req)}\n`, "utf8", (err) => {
        if (err) {
          const entry = this.pending.get(req.id);
          if (entry) {
            this.pending.delete(req.id);
            clearTimeout(entry.timer);
            reject(err);
          }
        }
      });
    });
  }

  async releaseAndReset(inFlight: boolean): Promise<{ releasedButtons: number; releasedKeys: number }> {
    const child = this.proc;
    if (!child || child.exitCode !== null) {
      return { releasedButtons: 0, releasedKeys: 0 };
    }
    if (!inFlight && child.stdin?.writable) {
      try {
        const res = await this.send({ id: `rel_${Date.now()}`, cmd: "release_all" }, 2000);
        return {
          releasedButtons: typeof res.releasedButtons === "number" ? res.releasedButtons : 0,
          releasedKeys: typeof res.releasedKeys === "number" ? res.releasedKeys : 0,
        };
      } catch {
        // Fall through to SIGTERM, which also runs releaseAllHeldInput() inside the helper.
      }
    }
    // Helper is blocked mid-action (e.g. drag/type) or unresponsive: SIGTERM triggers its signal handler,
    // which immediately releases every held mouse button and keyboard key before exiting.
    await this.terminateChild(child);
    return { releasedButtons: 0, releasedKeys: 0 };
  }

  async close(): Promise<void> {
    const child = this.proc;
    if (!child || child.exitCode !== null) return;
    if (child.stdin?.writable && this.pending.size === 0) {
      try {
        await this.send({ id: `quit_${Date.now()}`, cmd: "quit" }, 1500);
      } catch {
        // Fall through to terminate.
      }
    }
    await this.terminateChild(child);
  }

  private terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(killTimer);
        resolve();
      };
      child.once("exit", done);
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        child.kill("SIGTERM");
      } catch {
        done();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
    });
  }
}

export interface MacScreenControllerOptions {
  platform: PersonalComputerPlatform;
  computerName: string;
  helperPath?: string;
  transport?: MacScreenTransport;
  timeoutMs?: number;
  onPermissionNeeded?: (missing: PcMacPermission[], botTitle: string, action: PersonalComputerScreenAction) => void;
}

type InFlightEntry = {
  runId: string;
  stopped: boolean;
  isInput: boolean;
  cancel: () => void;
};

function parseMissingPermissions(raw: unknown): PcMacPermission[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PcMacPermission[] = [];
  for (const item of raw) {
    if (item === "accessibility" || item === "screen_recording") out.push(item);
  }
  return out.length > 0 ? out : undefined;
}

function actionForFrame(frame: PcScreenHubFrame): PersonalComputerScreenAction {
  switch (frame.t) {
    case "pc_screenshot":
      return "screenshot";
    case "pc_screen_tree":
      return "screen_tree";
    case "pc_screen_act":
      return "screen_act";
    case "pc_screen_input":
      return "screen_input";
  }
}

function resultTypeForFrame(frame: PcScreenHubFrame): PcScreenClientFrame["t"] {
  switch (frame.t) {
    case "pc_screenshot":
      return "pc_screenshot_result";
    case "pc_screen_tree":
      return "pc_screen_tree_result";
    case "pc_screen_act":
      return "pc_screen_act_result";
    case "pc_screen_input":
      return "pc_screen_input_result";
  }
}

/**
 * Handles macOS screen & app frames (`pc_screenshot`, `pc_screen_tree`, `pc_screen_act`, `pc_screen_input`)
 * on a person's own computer. Enforces macOS-only check, plain permission guidance, desktop permission
 * walkthrough notification, and immediate release of held mouse buttons / keyboard keys on Stop or shutdown.
 */
export class MacScreenController {
  private readonly platform: PersonalComputerPlatform;
  private readonly computerName: string;
  private readonly helperPath: string | undefined;
  private readonly timeoutMs: number;
  private readonly onPermissionNeeded:
    | ((
        missing: PcMacPermission[],
        botTitle: string,
        action: PersonalComputerScreenAction,
      ) => void)
    | undefined;
  private transport: MacScreenTransport | null;
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private inFlight: InFlightEntry | null = null;
  private heldInput = false;

  constructor(options: MacScreenControllerOptions) {
    this.platform = options.platform;
    this.computerName = options.computerName;
    this.helperPath = options.helperPath;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.onPermissionNeeded = options.onPermissionNeeded;
    this.transport = options.transport ?? null;
  }

  /** True while the lead has a mouse button or key held down across calls. */
  hasHeldInput(): boolean {
    return this.heldInput;
  }

  private getTransport(): MacScreenTransport | { error: string } {
    if (this.transport) return this.transport;
    const bin = resolveMacScreenHelperPath(this.helperPath);
    if (!bin) {
      return {
        error:
          `The macOS screen helper isn't bundled in this build of fleetd on ${this.computerName}. ` +
          "Update or reinstall the signed fleetd desktop app to use screen and app control.",
      };
    }
    this.transport = new ProcessMacScreenTransport(bin);
    return this.transport;
  }

  /** Executes a screen/app frame sequentially against the helper. */
  handle(frame: PcScreenHubFrame): Promise<PcScreenClientFrame> {
    const task = this.queue.then(() => this.runFrame(frame));
    // Keep the queue advancing even if a call rejects internally.
    this.queue = task.catch(() => undefined);
    return task;
  }

  private async runFrame(frame: PcScreenHubFrame): Promise<PcScreenClientFrame> {
    const resType = resultTypeForFrame(frame);
    if (this.platform !== "macos") {
      return { t: resType, id: frame.id, runId: frame.runId, error: PC_REFUSE.macOnlyScreen } as PcScreenClientFrame;
    }

    const transportOrErr = this.getTransport();
    if ("error" in transportOrErr) {
      return { t: resType, id: frame.id, runId: frame.runId, error: transportOrErr.error } as PcScreenClientFrame;
    }

    let cancelWait!: () => void;
    const stopPromise = new Promise<MacScreenHelperResponse>((resolve) => {
      cancelWait = () => resolve({ id: "", ok: false, code: "stopped", error: PC_REFUSE.stoppedByPerson });
    });

    const entry: InFlightEntry = {
      runId: frame.runId,
      stopped: false,
      isInput: frame.t === "pc_screen_input",
      cancel: cancelWait,
    };
    this.inFlight = entry;

    const req = this.toHelperRequest(frame);
    let raw: MacScreenHelperResponse;
    try {
      const sendPromise = transportOrErr.send(req, this.timeoutMs);
      // Avoid unhandled rejection if stop() wins the race before sendPromise rejects.
      sendPromise.catch(() => {});
      raw = await Promise.race([sendPromise, stopPromise]);
    } catch (err) {
      this.inFlight = null;
      if (entry.stopped) {
        return {
          t: resType,
          id: frame.id,
          runId: frame.runId,
          stoppedByPerson: true,
          error: PC_REFUSE.stoppedByPerson,
        } as PcScreenClientFrame;
      }
      const message = err instanceof Error ? err.message : String(err);
      return { t: resType, id: frame.id, runId: frame.runId, error: message } as PcScreenClientFrame;
    } finally {
      if (this.inFlight === entry) this.inFlight = null;
    }

    if (entry.stopped || raw.code === "stopped") {
      return {
        t: resType,
        id: frame.id,
        runId: frame.runId,
        stoppedByPerson: true,
        error: PC_REFUSE.stoppedByPerson,
      } as PcScreenClientFrame;
    }

    if (raw.ok !== true) {
      const missing = parseMissingPermissions(raw.missing);
      if (raw.code === "missing_permission" && missing) {
        this.onPermissionNeeded?.(missing, frame.botTitle, actionForFrame(frame));
        return {
          t: resType,
          id: frame.id,
          runId: frame.runId,
          missingPermissions: missing,
          error: pcMissingPermissionMessage(this.computerName, missing),
        } as PcScreenClientFrame;
      }
      const errMsg = typeof raw.error === "string" && raw.error ? raw.error : "Mac screen action failed.";
      return { t: resType, id: frame.id, runId: frame.runId, error: errMsg } as PcScreenClientFrame;
    }

    // Track held input state across mouse_down / key_down / mouse_up / key_up.
    if (frame.t === "pc_screen_input") {
      if (raw.held === true || frame.inputKind === "mouse_down" || frame.inputKind === "key_down") {
        this.heldInput = true;
      } else if (frame.inputKind === "mouse_up" || frame.inputKind === "key_up") {
        this.heldInput = false;
      }
    }

    return this.toClientFrame(frame, raw);
  }

  /**
   * Stops any running screen call and unconditionally releases every held mouse button and keyboard key.
   * Returns true if a screen call was stopped or any held input was released.
   */
  async stop(runId?: string): Promise<boolean> {
    const active = this.inFlight;
    const matchesRun = active !== null && (runId === undefined || active.runId === runId);
    const shouldRelease = matchesRun || (runId === undefined && this.heldInput);
    if (!shouldRelease) return false;

    if (matchesRun && active) {
      active.stopped = true;
      active.cancel();
    }
    const wasHeld = this.heldInput;
    this.heldInput = false;

    if (this.transport) {
      const res = await this.transport.releaseAndReset(matchesRun);
      return matchesRun || wasHeld || res.releasedButtons > 0 || res.releasedKeys > 0;
    }
    return matchesRun || wasHeld;
  }

  async shutdown(): Promise<void> {
    if (this.inFlight) {
      this.inFlight.stopped = true;
      this.inFlight.cancel();
    }
    this.heldInput = false;
    if (this.transport) {
      await this.transport.close();
    }
  }

  private nextId(): string {
    this.seq += 1;
    return `ms_${this.seq}`;
  }

  private toHelperRequest(frame: PcScreenHubFrame): MacScreenHelperRequest {
    const id = this.nextId();
    switch (frame.t) {
      case "pc_screenshot":
        return {
          id,
          cmd: "screenshot",
          ...(frame.app ? { app: frame.app } : {}),
          ...(frame.windowTitle ? { windowTitle: frame.windowTitle } : {}),
          ...(frame.maxWidth !== undefined ? { maxWidth: frame.maxWidth } : {}),
        };
      case "pc_screen_tree":
        return {
          id,
          cmd: "tree",
          ...(frame.app ? { app: frame.app } : {}),
          ...(frame.windowTitle ? { windowTitle: frame.windowTitle } : {}),
          ...(frame.root ? { root: frame.root } : {}),
          ...(frame.interactiveOnly !== undefined ? { interactiveOnly: frame.interactiveOnly } : {}),
          ...(frame.maxDepth !== undefined ? { maxDepth: frame.maxDepth } : {}),
          ...(frame.maxNodes !== undefined ? { maxNodes: frame.maxNodes } : {}),
        };
      case "pc_screen_act":
        return {
          id,
          cmd: "act",
          ref: frame.ref,
          op: frame.act,
          ...(frame.text !== undefined ? { text: frame.text } : {}),
          ...(frame.replace !== undefined ? { replace: frame.replace } : {}),
          ...(frame.option !== undefined ? { option: frame.option } : {}),
          ...(frame.direction !== undefined ? { direction: frame.direction } : {}),
          ...(frame.amount !== undefined ? { amount: frame.amount } : {}),
        };
      case "pc_screen_input":
        return {
          id,
          cmd: "input",
          inputKind: frame.inputKind,
          ...(frame.x !== undefined ? { x: frame.x } : {}),
          ...(frame.y !== undefined ? { y: frame.y } : {}),
          ...(frame.toX !== undefined ? { toX: frame.toX } : {}),
          ...(frame.toY !== undefined ? { toY: frame.toY } : {}),
          ...(frame.button !== undefined ? { button: frame.button } : {}),
          ...(frame.deltaX !== undefined ? { deltaX: frame.deltaX } : {}),
          ...(frame.deltaY !== undefined ? { deltaY: frame.deltaY } : {}),
          ...(frame.key !== undefined ? { key: frame.key } : {}),
          ...(frame.text !== undefined ? { text: frame.text } : {}),
        };
    }
  }

  private toClientFrame(frame: PcScreenHubFrame, raw: MacScreenHelperResponse): PcScreenClientFrame {
    switch (frame.t) {
      case "pc_screenshot":
        return {
          t: "pc_screenshot_result",
          id: frame.id,
          runId: frame.runId,
          ...(typeof raw.jpegB64 === "string" ? { jpegB64: raw.jpegB64 } : {}),
          ...(typeof raw.width === "number" ? { width: raw.width } : {}),
          ...(typeof raw.height === "number" ? { height: raw.height } : {}),
          ...(typeof raw.imageWidth === "number" ? { imageWidth: raw.imageWidth } : {}),
          ...(typeof raw.imageHeight === "number" ? { imageHeight: raw.imageHeight } : {}),
          ...(typeof raw.app === "string" ? { app: raw.app } : {}),
          ...(typeof raw.bundleId === "string" ? { bundleId: raw.bundleId } : {}),
          ...(typeof raw.windowTitle === "string" ? { windowTitle: raw.windowTitle } : {}),
          ...(isBounds(raw.windowBounds) ? { windowBounds: raw.windowBounds } : {}),
          coordinateSpace: "logical_points",
        };
      case "pc_screen_tree":
        return {
          t: "pc_screen_tree_result",
          id: frame.id,
          runId: frame.runId,
          ...(typeof raw.snapshotId === "string" ? { snapshotId: raw.snapshotId } : {}),
          ...(typeof raw.app === "string" ? { app: raw.app } : {}),
          ...(typeof raw.bundleId === "string" ? { bundleId: raw.bundleId } : {}),
          ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
          ...(typeof raw.windowTitle === "string" ? { windowTitle: raw.windowTitle } : {}),
          ...(typeof raw.nodeCount === "number" ? { nodeCount: raw.nodeCount } : {}),
          ...(typeof raw.truncated === "boolean" ? { truncated: raw.truncated } : {}),
          ...(raw.tree && typeof raw.tree === "object" ? { tree: raw.tree as Record<string, unknown> } : {}),
          ...(Array.isArray(raw.apps) ? { apps: raw.apps as Record<string, unknown>[] } : {}),
        };
      case "pc_screen_act":
        return {
          t: "pc_screen_act_result",
          id: frame.id,
          runId: frame.runId,
          ok: true,
          ...(typeof raw.ref === "string" ? { ref: raw.ref } : {}),
          act: frame.act,
          ...(typeof raw.action === "string" ? { action: raw.action } : {}),
          ...(typeof raw.role === "string" ? { role: raw.role } : {}),
          ...(typeof raw.label === "string" ? { label: raw.label } : {}),
          ...(typeof raw.app === "string" ? { app: raw.app } : {}),
          ...(typeof raw.background === "boolean" ? { background: raw.background } : {}),
          ...(typeof raw.option === "string" ? { option: raw.option } : {}),
        };
      case "pc_screen_input":
        return {
          t: "pc_screen_input_result",
          id: frame.id,
          runId: frame.runId,
          ok: true,
          inputKind: frame.inputKind,
          ...(raw.held === true ? { held: true } : {}),
        };
    }
  }
}

function isBounds(v: unknown): v is { x: number; y: number; width: number; height: number } {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.x === "number" &&
    typeof o.y === "number" &&
    typeof o.width === "number" &&
    typeof o.height === "number"
  );
}
