import { requireBench } from "./bench_store.ts";

export function jcs(value: unknown): string {
  if (Array.isArray(value)) return `[${Array.from(value, jcs).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${jcs(key)}:${jcs(Reflect.get(value, key))}`).join(",")}}`;
  }
  requireBench(value === null || typeof value === "boolean" || Number.isFinite(value) ||
    (typeof value === "string" && value.isWellFormed()));
  return JSON.stringify(value);
}
