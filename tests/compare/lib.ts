import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, "../..");

/** `--flag value` from argv, else the environment variable, else the default. */
export const arg = (flag: string, env?: string, fallback?: string): string | undefined => {
  const i = process.argv.indexOf(flag);
  if (i >= 0) return process.argv[i + 1];
  return (env === undefined ? undefined : process.env[env]) ?? fallback;
};
export const has = (flag: string) => process.argv.includes(flag);

/** A new directory under $TMPDIR/fc. Names stay short: a node's socket lives a few levels down, within SUN_LEN. */
export const scratch = (name: string) => {
  const root = path.join(process.env.TMPDIR ?? os.tmpdir(), "fc");
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, `${name}-`));
};
