// Git.cafe API 0.0.0, /api/openapi/json. Read only the fields we use, without coercing missing data.
import { HOSTS, pathOf, repoOfKey } from "../../shared/git_host.ts";
import { GhError } from "../../hub/train/host_types.ts";
import type { HostCall } from "../call.ts";

export type Row = Record<string, unknown>;
export function ensure(ok: unknown, why = "unexpected response"): asserts ok {
  if (!ok) throw GhError.failed(`GitCafe: ${why}`);
}
export function row(value: unknown): Row {
  ensure(value && typeof value === "object" && !Array.isArray(value));
  return value as Row;
}
export function list(value: unknown): unknown[] {
  ensure(Array.isArray(value));
  return value;
}
export const rows = (value: unknown) => list(value).map(row);
export function string(value: unknown): string {
  ensure(typeof value === "string");
  return value;
}
export function name(value: unknown) {
  const s = string(value);
  ensure(s.trim());
  return s;
}
export const nullable = (value: unknown) => (value === null ? null : string(value));
export function number(value: unknown, min = 1): number {
  ensure(typeof value === "number" && Number.isSafeInteger(value) && value >= min);
  return value;
}
export function bool(value: unknown): boolean {
  ensure(typeof value === "boolean");
  return value;
}
export function one<const T extends string>(value: unknown, ...choices: T[]): T {
  ensure(choices.includes(value as T));
  return value as T;
}
export function oid(value: unknown) {
  const s = string(value);
  ensure(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(s) && !/^0+$/.test(s), "invalid commit ID");
  return s;
}
export function date(value: unknown) {
  const s = string(value);
  ensure(Number.isFinite(Date.parse(s)));
  return s;
}
export function part(value: unknown) {
  const s = name(value);
  ensure(s !== "." && s !== "..");
  return encodeURIComponent(s);
}
export function key(repo: string) {
  const full = `${HOSTS.gitcafe.key}/${pathOf(repo)}`;
  ensure(repoOfKey(full) && (repo === full || repo === pathOf(full)), "invalid repository");
  return full;
}
export const root = (repo: string) => `/api/repos/${pathOf(key(repo))}`;
export const pr = (repo: string, n: number) => `${root(repo)}/pulls/${number(n)}`;
export const query = (path: string, params: Record<string, string>) => path + (path.includes("?") ? "&" : "?") + new URLSearchParams(params);
export function cursor(page: Row) {
  if (page.next === null) return undefined;
  const next = name(page.next);
  ensure(/^[A-Za-z0-9_-]+$/.test(next));
  return next;
}

export class HttpError extends GhError {
  constructor(readonly status: number) {
    super(status === 404 ? "missing" : "failed", `GitCafe returned HTTP ${status}`);
  }
}

export const missing = (e: unknown) => e instanceof HttpError && e.status === 404;

export type CafeCall = HostCall & {
  installation?: { appId: string; id: string; actorId: string };
};

export class Api {
  constructor(readonly call: CafeCall) {}

  async request(method: Parameters<HostCall>[0], path: string, body?: unknown, expected = 200) {
    const answer = await this.call(method, path, body);
    if (answer.status !== expected) throw new HttpError(answer.status);
    return row(answer.body);
  }
  get(path: string) {
    return this.request("GET", path);
  }

  async *pages(path: string) {
    const seen = new Set<string>();
    let after: string | undefined;
    do {
      const page = await this.get(after ? query(path, { after }) : path);
      after = cursor(page);
      if (after) {
        ensure(!seen.has(after), "repeated page cursor");
        seen.add(after);
      }
      yield page;
    } while (after);
  }

  async items(path: string, verify?: (page: Row) => void) {
    const all: Row[] = [];
    for await (const page of this.pages(path)) {
      verify?.(page);
      all.push(...rows(page.items));
    }
    return all;
  }
}
