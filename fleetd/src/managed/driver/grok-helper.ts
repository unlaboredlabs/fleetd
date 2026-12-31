import { constants, statfsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { BOX_ENV, PROGRAM_IN_BOX } from "../vm/pair.ts";
import type { Program } from "./program.ts";

// Grok Build 2.0.25 unpacks these in its private home. Neither that copy nor its compile
// cache is executable. Only the files here go into a fresh, read-only /program for Node.
export const runtime = ".grok/runtime/c465c84182e387a6ca04504d7a5237662061210e6299c51edd224312ea5bfd7d";
const manifest = "af2917975c8b99b101d63febdc2a474296bbb60436661589d2d527a54dd213c4";

export async function checkedFile(home: string, file: string, sum: string) {
  const path = join(home, runtime, file);
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await f.stat();
    if (await realpath(`/proc/self/fd/${f.fd}`) !== path || !info.isFile() || info.nlink !== 1 || info.size > 110_000_000) throw new Error();
    const data = await f.readFile();
    if (Bun.SHA256.hash(data, "hex") !== sum) throw new Error();
    return data;
  } finally {
    await f.close();
  }
}

export async function verifiedHelper(home: string) {
  let target: string | undefined;
  try {
    target = await mkdtemp(join(dirname(home), "grok-"));
    const sums = await checkedFile(home, "SHA256SUMS", manifest);
    for (const line of sums.toString().trim().split("\n")) {
      const [sum, file] = line.split("  ./");
      if (!file || !sum || !/^(node\/bin\/node$|grok-host-server\.node$|host-dist\/)/.test(file)) continue;
      const data = await checkedFile(home, file, sum);
      const { bavail, bsize } = statfsSync(target);
      if (bavail * bsize < data.byteLength + 4 * bsize) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      await mkdir(dirname(join(target, file)), { recursive: true });
      await writeFile(join(target, file), data, { mode: file === "node/bin/node" ? 0o755 : 0o644 });
    }
    await chmod(target, 0o755);
    return target;
  } catch (error) {
    if (target) await rm(target, { force: true, recursive: true });
    if ((error as NodeJS.ErrnoException)?.code === "ENOSPC") throw new Error("Grok Build’s helper could not be unpacked because the disk is full.");
    throw new Error("Grok Build’s helper files did not match the checked version.");
  }
}

export const home = join(BOX_ENV.HOME, ".grok");
const host = join(home, "agent-host");
export const socket = join(host, "daemon.sock");
const helperSocket = join(host, "helper.sock");
const supervisor = "grok-agent-host-supervisor";
const script = "462d60e8b5083ac8610f439eac226d0bc028d93d45e7988cbe207cdd52cb902a";

// This is the whole /bin/sh request from 2.0.25, including its script by hash. Only
// the CLI's pid and selected model vary. No part of the request goes into the launch.
export function expectedSupervisor(pid: string, model: string) {
  return [
    "/bin/sh", "-c", script, supervisor, socket, `${host}/daemon-a109e3be9da2c017-${pid}.remote-settings.json`, "99", "1",
    "/usr/bin/true", "--use-system-ca", "--max-semi-space-size=8", "--heap-growing-percent=50", home + "/helper/bin/host.cjs",
    "--listen", "unix://" + socket, "--blobs-dir", host, "--stop-on-stdin-close", "--local-loop", "--model-id", model,
    "--admission", "local", "--deno", join(BOX_ENV.HOME, runtime, "deno/bin/deno"), "--output-cut-off", "fail",
    "--grok-host-server", `/proc/${pid}/exe`, "--grok-client-hooks",
  ];
}

export async function checkSockets(privateHome: string) {
  const parent = join(privateHome, ".grok/agent-host");
  if (await realpath(parent) !== parent) throw new Error("Grok Build’s helper folder is a link.");
  for (const name of ["daemon.sock", "helper.sock"]) {
    if (await lstat(join(parent, name)).catch(error => { if (error.code !== "ENOENT") throw error; })) {
      throw new Error("Grok Build’s helper socket is already in use.");
    }
  }
}

export function supervisorCheck(model: string) {
  let used = false;
  return (exe: string, cwd: string, words: string[]) => {
    const pid = /^\/proc\/([1-9]\d*)\/exe$/.exec(words[28] ?? "")?.[1];
    if (used || !pid || exe !== "/bin/sh" || cwd !== PROGRAM_IN_BOX ||
        JSON.stringify(words) !== JSON.stringify(expectedSupervisor(pid, model))) throw new Error("Grok Build requested an unexpected helper start.");
    used = true;
  };
}

/** Why fleetd ended the CLI, if it did. A CLI that ended by itself is reported as that, also when the end of the
 * helper it took along was seen first. */
export class Ending {
  why: string | undefined;
  private ours = false;
  constructor(private readonly program: () => ChildProcess | undefined) {}

  /** Ends the CLI for this reason, or gives it that long to end by itself first. */
  fail = (why: string, waitMs = 0) => {
    this.why ??= why;
    if (waitMs) setTimeout(() => this.end(), waitMs).unref();
    else this.end();
  };
  end() {
    const program = this.program();
    // Its exit is told only once its output is read, which can be later than this.
    if (program && (program.exitCode !== null || program.signalCode !== null)) return;
    this.ours = true;
    program?.kill();
  }
  exited() {
    if (!this.ours) this.why = undefined;
  }
}

/** How long a CLI whose helper is gone has to be seen ending too. */
const OWN_END_MS = 2_000;

// A dead CLI takes its private listener and helper with it. A dead helper must
// end the CLI too, before it can request another start or leave a prompt hanging.
export async function watchHelper(child: ChildProcess, helper: Bun.Subprocess<"ignore", "pipe", "ignore">, ready: () => void, fail: Ending["fail"]) {
  const stop = () => helper.kill("SIGKILL");
  child.once("exit", stop);
  let line = "";
  let listening = false;
  for await (const chunk of helper.stdout) {
    if (listening) continue;
    line += Buffer.from(chunk).toString();
    if (line.includes("\n")) {
      if (!line.startsWith("listening unix://" + helperSocket + "\n")) throw new Error("Grok Build’s helper did not start.");
      listening = true;
      ready();
    }
  }
  await helper.exited;
  child.off("exit", stop);
  if (child.exitCode === null && child.signalCode === null) fail("Grok Build’s helper stopped unexpectedly.", OWN_END_MS);
}

export function helperLaunch(model: string, endpoint: string, key: string, program: () => ChildProcess | undefined, fail: Ending["fail"]): NonNullable<Program["helper"]> {
  const check = supervisorCheck(model);
  return (box, { argv, exe, cwd }, answer) => {
    if (!argv.includes(supervisor) && argv[4] !== socket && !argv[2]?.includes("sweep_leftovers=$4")) return;
    let stopped = false;
    let proc: Bun.Subprocess | undefined;
    const stop = () => { stopped = true; proc?.kill("SIGKILL"); };
    const run = async () => {
      check(exe, cwd, argv.with(2, Bun.SHA256.hash(argv[2] ?? "", "hex")));
      const child = program();
      if (!child || !answer.grok) throw new Error("Grok Build could not start its helper.");
      const folder = await verifiedHelper(box.files.private);
      try {
        await checkSockets(box.files.private);
        if (stopped || child.exitCode !== null || child.signalCode !== null) return;
        const cmd = box.program.command([
          "--disable-sigusr1", "/program/host-dist/bin/xai-grok-agent-host.cjs",
          "--listen", "unix://" + helperSocket, "--blobs-dir", host, "--local-loop", "--model-id", model,
          "--admission", "local", "--output-cut-off", "fail", "--grok-host-server-addon", "/program/grok-host-server.node", "--grok-client-hooks",
        ], { cwd: PROGRAM_IN_BOX, helper: { files: folder, start: "node/bin/node" } });
        const helper = Bun.spawn(cmd, {
          env: {
            // Its commands have what it has: without TMPDIR their "$TMPDIR/x" was "/x".
            ...BOX_ENV, TMPDIR: "/tmp", FLEETD_GROK_PIPE: "1", GROK_HOME: home, GROK_MEMORY: "0", GROK_SUBAGENTS: "0", GROK_GOAL: "0",
            CURSOR_PRIVATE_INFERENCE_BASE_URL: endpoint, CURSOR_PRIVATE_INFERENCE_MODEL: model, CURSOR_PRIVATE_INFERENCE_API_KEY: key,
          },
          stdio: ["ignore", "pipe", "ignore"],
        });
        proc = helper;
        await watchHelper(child, helper, answer.grok, fail);
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    };
    void run().then(() => answer.exit(1), error => {
      stop();
      fail(error.message.startsWith("Grok Build") ? error.message : "Grok Build could not start its helper.");
      answer.exit(125);
    });
    return { async input() {}, end() {}, signal: stop, closed: stop, resize() {} };
  };
}
