import { mkdirSync } from "node:fs";

export function prepareOutput(defaultDir: string): string {
  const dir = process.env.FLEETD_CHECK_FIXTURES;
  if (dir === undefined) return defaultDir;
  mkdirSync(dir);
  return dir;
}
