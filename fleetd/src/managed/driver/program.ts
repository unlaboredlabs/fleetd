import { statfsSync } from "node:fs";
import { chown, mkdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { Masker } from "../../node/mask.ts";
import type { Box, Handle } from "./command.ts";
import type { Driver } from "../../node/runner/host/session.ts";
import type { Conversation } from "./conversation.ts";
import type { Operations } from "./operations.ts";

/** The service prepares this with the existing runner specs. Only program settings go here. Sign-ins,
 * repository variables and the tools themselves are delivered separately to the command box. */
export type Start = {
  sessionId: string;
  cwd: string;
  program: string;
  args: string[];
  env: Record<string, string>;
  transcript: string;
  files: { path: string; text: string; mode?: number }[];
};

// The service supplies a per-start stand-in using the program's usual sign-in method.
export type SignIn = { header: "authorization" | "x-api-key" | "x-goog-api-key"; value: string; grok?: boolean; google?: boolean };

export interface Program {
  envFile?: string;
  /** A mark for the program's shell plugin to recognize a refusal even if a real command exits 125. */
  refusalMark?: string;
  /** All paths when a single file_change item stands for a patch to several files. */
  paths?: WeakMap<object, string[]>;
  conversation(home: string, mask: (lines: string) => string, ops: Operations, maskBytes?: (bytes: Uint8Array) => boolean): Conversation;
  start(restored: string | undefined, doors: Box["doors"], requestMasker: () => Masker, interruptedRequest?: (run: string) => boolean): {
    cwd?: string; signIn?: SignIn; args: string[]; env: Record<string, string>; driver: Driver;
    /** A program driven over its own socket instead of its standard streams. */
    attach?(child: ChildProcess): ChildProcess;
    relay?: { url: string; token: string; stop(): void };
  };
  /** A program whose own startup asks the stand-in shell for a helper. */
  helper?(box: Box, ...request: Parameters<Handle>): ReturnType<Handle> | undefined;
  /** A program that reports a timeout before the shell can tell it whether the command started. */
  terminated?(command: string, neverRan: Promise<boolean>): void;
  /** Whether the request was changed in place to include the confirmed outcome. */
  explain?(request: unknown): Promise<boolean>;
  /** Only for placement. The original argv always goes to the command helper. */
  command(argv: string[]): { command?: string; by?: "program" };
}

// Only an executable in the command box can be a tool server. Keep its argv as words.
export function wrapToolServers(servers: unknown[], program: string) {
  for (const entry of servers) {
    const server = entry as { command: string; args: string[] };
    if (!server.command || !Array.isArray(server.args)) throw new Error(`Managed ${program} needs a command for each tool server.`);
    if (server.command === "/bin/sh" && server.args[0] === "-c" && server.args[1] === 'exec "$@"' && server.args[2] === "tool-server") continue;
    server.args = ["-c", 'exec "$@"', "tool-server", server.command, ...server.args];
    server.command = "/bin/sh";
  }
}

export function shell(argv: string[]) {
  if (!/(^|\/)(ba|z)?sh$/.test(argv[0]!)) return;
  if (argv[2] === 'exec "$@"' && argv[3] === "tool-server") return;
  // Unknown shell invocation, including a script file, must go through placement too.
  let at = 1;
  // `-c -l <text>` too: what follows `-c` isn't the text while it is another option.
  while (/^-[cl]+$/.test(argv[at] ?? "")) at++;
  return argv.slice(1, at).some(option => option.includes("c")) ? argv[at] ?? "" : "";
}

// One word of a shell's text, with its quoted parts.
const word = /(?:[^\s'"\\;&|()<>]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+/sy;

/** What the shell makes of a word. Undefined: it would first fill something in. */
function literal(text: string): string | undefined {
  let out = "";
  for (const [part] of text.matchAll(/'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^'"\\]+/gs)) {
    if (part[0] === "'") out += part.slice(1, -1);
    else if (part[0] === "\\") out += part === "\\\n" ? "" : part[1];
    else if (/[$`]/.test(part) || (part[0] !== '"' && /[*?[~{]/.test(part))) return;
    else out += part[0] === '"' ? part.slice(1, -1).replace(/\\(["\\\n])/g, (_, one) => one === "\n" ? "" : one) : part;
  }
  return out;
}

/** The last `eval` of a script that isn't inside a quoted text, with one word after it: what comes before, what it runs, and what follows. */
export function lastEval(script: string): { before: string; runs: string | undefined; then: string } | undefined {
  let found: ReturnType<typeof lastEval>;
  let after = false;
  let before = "";
  for (let at = 0; at < script.length;) {
    if (script[at] === "#") {
      at = script.indexOf("\n", at);
      if (at < 0) break;
      continue;
    }
    word.lastIndex = at;
    const text = word.exec(script)?.[0];
    if (!text) {
      if (!/[ \t]/.test(script[at++]!)) after = false;
      continue;
    }
    at += text.length;
    if (after) found = { before, runs: literal(text), then: script.slice(at) };
    after = !after && literal(text) === "eval";
    if (after) before = script.slice(0, at - text.length);
  }
  return found;
}

// Before starting the program, in its private home. Replace even a file left by a dead program
// without writing through it or any directory link.
export async function put(home: string, file: string, contents: string | Buffer, mode = 0o600) {
  if (!file || file.startsWith("..") || relative(home, join(home, file)) !== file) throw new Error("unexpected program file");
  const { uid, gid } = await stat(home);
  let dir = home;
  for (const part of dirname(file).split("/")) {
    dir = join(dir, part);
    const made = await mkdir(dir, { recursive: true, mode: 0o700 });
    if (await realpath(dir) !== dir) throw new Error("program folder is a link");
    if (made) await chown(dir, uid, gid);
  }
  const size = typeof contents === "string" ? Buffer.byteLength(contents) : contents.byteLength;
  const { bavail, bsize } = statfsSync(dir);
  if (bavail * bsize < size + 4 * bsize) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  const temp = join(dir, crypto.randomUUID());
  await writeFile(temp, contents, { flag: "wx", mode });
  await chown(temp, uid, gid);
  await rename(temp, join(home, file));
}
