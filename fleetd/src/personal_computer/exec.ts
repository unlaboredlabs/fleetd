// Command execution, detached-descendant termination, and file access on the person's own computer.
// Runs in the person's real `$HOME` with their login shell `PATH` and tools, masks known secrets in output,
// and tags every spawned command with `FLEETD_PC_RUN_ID` so Stop kills both the process group AND any
// detached / `setsid` / double-forked descendants. Pure Node APIs only.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  closeSync,
  constants as fsConstants,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { Masker } from "../node/mask.ts";
import {
  PC_FETCH_CHUNK_BYTES,
  PC_FETCH_FILE_BYTES,
  PC_OUTPUT_BYTES,
  PC_READ_FILE_BYTES,
  PC_WRITE_FILE_BYTES,
} from "../shared/personal_computer.ts";

/** Environment variable stamped on every command run so Stop can find and kill even detached/setsid descendants. */
export const PC_RUN_ENV_KEY = "FLEETD_PC_RUN_ID";

/** Resolves `~`, `~/...`, relative paths (against `homeDir`), or absolute paths on this computer. */
export function resolveHomePath(rawPath: string, homeDir = homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) return join(homeDir, trimmed.slice(2));
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(homeDir, trimmed);
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Chooses the person's real login shell so commands inherit their login `PATH` and installed tools. */
export function selectLoginShell(): { shell: string; argsFor: (command: string) => string[] } {
  const candidates = [
    process.env.SHELL,
    ...(process.platform === "darwin" ? ["/bin/zsh", "/bin/bash", "/bin/sh"] : ["/bin/bash", "/bin/zsh", "/bin/sh"]),
  ].filter((v): v is string => typeof v === "string" && v.length > 0);
  const shell = candidates.find(isExecutable) ?? "/bin/sh";
  const base = basename(shell);
  const argsFor = (command: string): string[] => {
    if (base === "zsh" || base === "bash" || base === "fish" || base === "ksh") {
      return ["-l", "-c", command];
    }
    return ["-l", "-c", command];
  };
  return { shell, argsFor };
}

/** Finds every live PID carrying `FLEETD_PC_RUN_ID=<runId>` (even processes that called `setsid()` or double-forked). */
export function findRunPids(runId: string): number[] {
  const needle = `${PC_RUN_ENV_KEY}=${runId}`;
  const found = new Set<number>();
  const self = process.pid;
  const parent = process.ppid;

  if (process.platform === "linux") {
    let entries: string[] = [];
    try {
      entries = readdirSync("/proc");
    } catch {
      return [];
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === self || pid === parent || pid <= 1) continue;
      try {
        const envRaw = readFileSync(`/proc/${pid}/environ`, "utf8");
        if (envRaw.split("\0").includes(needle)) found.add(pid);
      } catch {
        // Process exited or owned by another user.
      }
    }
    return [...found];
  }

  if (process.platform === "darwin") {
    try {
      const out = execFileSync("ps", ["eww", "-ax", "-o", "pid=,command="], {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 3000,
      });
      for (const line of out.split("\n")) {
        if (!line.includes(needle)) continue;
        const match = /^\s*(\d+)\s+/.exec(line);
        if (!match) continue;
        const pid = Number(match[1]);
        if (pid === self || pid === parent || pid <= 1) continue;
        // Verify token boundary around `FLEETD_PC_RUN_ID=<runId>`.
        const idx = line.indexOf(needle);
        const before = idx > 0 ? line[idx - 1] : " ";
        const after = idx + needle.length < line.length ? line[idx + needle.length] : " ";
        if ((before === " " || before === "\t") && (after === " " || after === "\t" || after === "\r" || after === "\n")) {
          found.add(pid);
        }
      }
    } catch {
      // Ignore ps failure; process-group kill still runs.
    }
    return [...found];
  }

  return [];
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function sendSignalSafe(target: number, sig: NodeJS.Signals): void {
  try {
    process.kill(target, sig);
  } catch {
    // Already dead or inaccessible.
  }
}

const delay = (ms: number) => new Promise<void>((resolveDelay) => setTimeout(resolveDelay, ms));

/**
 * Terminates a running command AND every process it started, including detached / `setsid` / double-forked
 * descendants carrying `FLEETD_PC_RUN_ID=<runId>`. Sends SIGTERM first, waits briefly, then SIGKILLs survivors.
 */
export async function killRunTree(rootPid: number | undefined, runId: string): Promise<void> {
  const signalPass = (sig: NodeJS.Signals): number[] => {
    const pids = new Set<number>(findRunPids(runId));
    if (rootPid !== undefined && rootPid > 1) {
      sendSignalSafe(-rootPid, sig);
      pids.add(rootPid);
    }
    for (const pid of pids) {
      sendSignalSafe(pid, sig);
    }
    return [...pids];
  };

  let targets = signalPass("SIGTERM");
  const deadline = Date.now() + 250;
  while (Date.now() < deadline) {
    const alive = targets.some((pid) => isPidAlive(pid)) || findRunPids(runId).length > 0;
    if (!alive) return;
    await delay(25);
  }

  // Second scan catches grandchildren spawned while SIGTERM was being delivered.
  targets = signalPass("SIGKILL");
  const killDeadline = Date.now() + 200;
  while (Date.now() < killDeadline) {
    const alive = targets.some((pid) => isPidAlive(pid)) || findRunPids(runId).length > 0;
    if (!alive) return;
    await delay(20);
  }
}

export type RunPersonalCommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  stoppedByPerson?: boolean;
  error?: string;
};

export type RunningPersonalCommand = {
  promise: Promise<RunPersonalCommandResult>;
  stop: () => Promise<void>;
};

/** Runs one command in the person's login shell and real `$HOME` with output caps, secret masking, and clean Stop. */
export function runPersonalCommand(opts: {
  runId: string;
  command: string;
  cwd?: string;
  timeoutSec: number;
  homeDir?: string;
}): RunningPersonalCommand {
  const homeDir = opts.homeDir ?? homedir();
  const cwd = opts.cwd ? resolveHomePath(opts.cwd, homeDir) : homeDir;
  try {
    const st = statSync(cwd);
    if (!st.isDirectory()) {
      return {
        promise: Promise.resolve({
          stdout: "",
          stderr: "",
          exitCode: null,
          timedOut: false,
          truncated: false,
          error: `Working directory is not a folder: ${cwd}`,
        }),
        stop: async () => {},
      };
    }
  } catch (err) {
    return {
      promise: Promise.resolve({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: false,
        truncated: false,
        error: `Cannot open working directory ${cwd}: ${(err as Error).message}`,
      }),
      stop: async () => {},
    };
  }

  const { shell, argsFor } = selectLoginShell();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    [PC_RUN_ENV_KEY]: opts.runId,
  };

  let child: ReturnType<typeof spawn> | undefined;
  let stoppedByPerson = false;
  let timedOut = false;
  let truncated = false;
  let finished = false;
  let stopPromise: Promise<void> | undefined;

  const stdoutChunks: Buffer[] = [];
  let stdoutBytes = 0;
  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;

  const appendCapped = (chunks: Buffer[], current: number, chunk: Buffer): number => {
    if (current >= PC_OUTPUT_BYTES) {
      truncated = true;
      return current;
    }
    const remaining = PC_OUTPUT_BYTES - current;
    if (chunk.length > remaining) {
      chunks.push(chunk.subarray(0, remaining));
      truncated = true;
      return PC_OUTPUT_BYTES;
    }
    chunks.push(chunk);
    return current + chunk.length;
  };

  const stop = (): Promise<void> => {
    stoppedByPerson = true;
    if (!stopPromise) {
      stopPromise = killRunTree(child?.pid, opts.runId);
    }
    return stopPromise;
  };

  const promise = new Promise<RunPersonalCommandResult>((resolveResult) => {
    try {
      child = spawn(shell, argsFor(opts.command), {
        cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finished = true;
      resolveResult({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: false,
        truncated: false,
        error: `Failed to start shell ${shell}: ${(err as Error).message}`,
      });
      return;
    }

    const timer = setTimeout(() => {
      if (finished) return;
      timedOut = true;
      void killRunTree(child?.pid, opts.runId);
    }, Math.max(1, opts.timeoutSec) * 1000);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stoppedByPerson) return;
      stdoutBytes = appendCapped(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stoppedByPerson) return;
      stderrBytes = appendCapped(stderrChunks, stderrBytes, chunk);
    });

    const finalize = (exitCode: number | null, error?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const waitKill = stoppedByPerson ? (stopPromise ?? killRunTree(child?.pid, opts.runId)) : Promise.resolve();
      void waitKill.finally(() => {
        if (stoppedByPerson) {
          resolveResult({
            stdout: "",
            stderr: "",
            exitCode: null,
            timedOut: false,
            truncated: false,
            stoppedByPerson: true,
          });
          return;
        }
        const masker = new Masker();
        const rawOut = Buffer.concat(stdoutChunks).toString("utf8");
        const rawErr = Buffer.concat(stderrChunks).toString("utf8");
        resolveResult({
          stdout: masker.text(rawOut),
          stderr: masker.text(rawErr),
          exitCode,
          timedOut,
          truncated,
          ...(error !== undefined ? { error } : {}),
        });
      });
    };

    child.on("error", (err) => {
      finalize(null, err.message);
    });
    child.on("close", (code) => {
      finalize(code);
    });
  });

  return { promise, stop };
}

function isLikelyBinary(buf: Buffer): boolean {
  if (buf.includes(0)) return true;
  // Trim up to 3 trailing bytes in case a chunk cut mid-UTF-8 codepoint.
  for (let trim = 0; trim <= Math.min(3, buf.length); trim++) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, buf.length - trim));
      return false;
    } catch {
      // Retry trimming trailing partial codepoint bytes.
    }
  }
  return true;
}

export type ReadPersonalFileResult = {
  content?: string;
  bytesRead?: number;
  totalBytes?: number;
  truncated?: boolean;
  nextOffset?: number;
  binary?: boolean;
  error?: string;
};

/** Reads UTF-8 text from a file on this computer, capping at `PC_READ_FILE_BYTES` and masking known secrets. */
export function readPersonalFile(opts: {
  path: string;
  offset?: number;
  limit?: number;
  homeDir?: string;
}): ReadPersonalFileResult {
  const resolved = resolveHomePath(opts.path, opts.homeDir);
  let totalBytes: number;
  try {
    const st = statSync(resolved);
    if (!st.isFile()) return { error: `Not a regular file: ${resolved}` };
    totalBytes = st.size;
  } catch (err) {
    return { error: `Cannot read ${resolved}: ${(err as Error).message}` };
  }

  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const maxBytes = Math.max(1, Math.min(Math.floor(opts.limit ?? PC_READ_FILE_BYTES), PC_READ_FILE_BYTES));
  if (offset >= totalBytes) {
    return { content: "", bytesRead: 0, totalBytes, truncated: false };
  }

  const toRead = Math.min(maxBytes, totalBytes - offset);
  const buf = Buffer.allocUnsafe(toRead);
  let bytesRead = 0;
  let fd: number | undefined;
  try {
    fd = openSync(resolved, "r");
    while (bytesRead < toRead) {
      const n = readSync(fd, buf, bytesRead, toRead - bytesRead, offset + bytesRead);
      if (n === 0) break;
      bytesRead += n;
    }
  } catch (err) {
    return { error: `Cannot read ${resolved}: ${(err as Error).message}` };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }

  const slice = buf.subarray(0, bytesRead);
  if (isLikelyBinary(slice)) {
    return {
      binary: true,
      totalBytes,
      error: `File appears to be binary (${totalBytes} bytes). Use action "fetch_file" to bring it to the workspace instead.`,
    };
  }

  const truncated = offset + bytesRead < totalBytes;
  const content = new Masker().text(slice.toString("utf8"));
  return {
    content,
    bytesRead,
    totalBytes,
    truncated,
    ...(truncated ? { nextOffset: offset + bytesRead } : {}),
  };
}

export type WritePersonalFileResult = {
  path?: string;
  bytesWritten?: number;
  error?: string;
};

/** Writes or appends UTF-8 text to a file on this computer, creating parent folders as needed. */
export function writePersonalFile(opts: {
  path: string;
  content: string;
  append?: boolean;
  homeDir?: string;
}): WritePersonalFileResult {
  const bytes = Buffer.byteLength(opts.content, "utf8");
  if (bytes > PC_WRITE_FILE_BYTES) {
    return { error: `Content exceeds the ${PC_WRITE_FILE_BYTES}-byte limit for write_file.` };
  }
  const resolved = resolveHomePath(opts.path, opts.homeDir);
  try {
    mkdirSync(dirname(resolved), { recursive: true });
    if (opts.append) {
      appendFileSync(resolved, opts.content, "utf8");
    } else {
      writeFileSync(resolved, opts.content, "utf8");
    }
    return { path: resolved, bytesWritten: bytes };
  } catch (err) {
    return { error: `Cannot write ${resolved}: ${(err as Error).message}` };
  }
}

function sha256File(path: string): string {
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(path, "r");
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

export type FetchPersonalFileChunkResult = {
  name?: string;
  bytes?: number;
  offset?: number;
  dataB64?: string;
  sha256?: string;
  error?: string;
};

/** Reads one binary chunk (up to `PC_FETCH_CHUNK_BYTES`) of a file (up to `PC_FETCH_FILE_BYTES`) to bring into the workspace. */
export function fetchPersonalFileChunk(opts: {
  path: string;
  offset: number;
  length: number;
  homeDir?: string;
}): FetchPersonalFileChunkResult {
  const resolved = resolveHomePath(opts.path, opts.homeDir);
  let totalBytes: number;
  try {
    const st = statSync(resolved);
    if (!st.isFile()) return { error: `Not a regular file: ${resolved}` };
    totalBytes = st.size;
  } catch (err) {
    return { error: `Cannot open ${resolved}: ${(err as Error).message}` };
  }
  if (totalBytes > PC_FETCH_FILE_BYTES) {
    return {
      error: `File is ${totalBytes} bytes, larger than the ${PC_FETCH_FILE_BYTES}-byte limit for fetch_file.`,
    };
  }
  const offset = Math.max(0, Math.floor(opts.offset));
  const length = Math.max(1, Math.min(Math.floor(opts.length), PC_FETCH_CHUNK_BYTES));
  const toRead = offset >= totalBytes ? 0 : Math.min(length, totalBytes - offset);
  const buf = Buffer.allocUnsafe(toRead);
  let bytesRead = 0;
  let fd: number | undefined;
  try {
    if (toRead > 0) {
      fd = openSync(resolved, "r");
      while (bytesRead < toRead) {
        const n = readSync(fd, buf, bytesRead, toRead - bytesRead, offset + bytesRead);
        if (n === 0) break;
        bytesRead += n;
      }
    }
    const sha256 = offset === 0 ? sha256File(resolved) : undefined;
    return {
      name: basename(resolved),
      bytes: totalBytes,
      offset,
      dataB64: buf.subarray(0, bytesRead).toString("base64"),
      ...(sha256 !== undefined ? { sha256 } : {}),
    };
  } catch (err) {
    return { error: `Cannot read ${resolved}: ${(err as Error).message}` };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}
