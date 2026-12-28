import { chown, mkdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { Masker } from "../../node/mask.ts";
import type { Box } from "./command.ts";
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
export type SignIn = { header: "authorization" | "x-api-key" | "x-goog-api-key"; value: string };

export interface Program {
  /** All paths when a single file_change item stands for a patch to several files. */
  paths?: WeakMap<object, string[]>;
  conversation(home: string, mask: (lines: string) => string, ops: Operations, maskBytes?: (bytes: Uint8Array) => boolean): Conversation;
  start(restored: string | undefined, doors: Box["doors"], requestMasker: () => Masker): {
    signIn?: SignIn; args: string[]; env: Record<string, string>; driver: Driver;
    /** A program driven over its own socket instead of its standard streams. */
    attach?(child: ChildProcess): ChildProcess;
    relay?: { url: string; token: string; stop(): void };
  };
  /** Only for placement. The original argv always goes to the command helper. */
  command(argv: string[]): { command?: string; by?: "program" };
}

export function shell(argv: string[]) {
  if (!/(^|\/)(ba|z)?sh$/.test(argv[0]!)) return;
  if (argv[2] === 'exec "$@"' && argv[3] === "tool-server") return;
  // Unknown shell invocation, including a script file, must go through placement too.
  return argv[1] === "-c" || argv[1] === "-lc" ? argv[2] ?? "" : "";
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
  const temp = join(dir, crypto.randomUUID());
  await writeFile(temp, contents, { flag: "wx", mode });
  await chown(temp, uid, gid);
  await rename(temp, join(home, file));
}
