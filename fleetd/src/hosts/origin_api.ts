// Cursor Origin v1alpha1. HostCall supplies credentials, rate limiting and read retries.
// https://docs.grok.com/build/agents-window/api/origin/openapi.yaml
import { GhError, isSha } from "../hub/train/host_types.ts";
import { HOSTS, pathOf, repoOfKey } from "../shared/git_host.ts";
import type { HostCall } from "./call.ts";

export type Row = Record<string, unknown>;
export function ensure(ok: unknown, why = "unexpected response from Origin"): asserts ok {
  if (!ok) throw GhError.failed(why);
}
export function row(value: unknown): Row {
  ensure(value && typeof value === "object" && !Array.isArray(value));
  return value as Row;
}
export function list(value: unknown): unknown[] {
  ensure(Array.isArray(value));
  return value;
}
export function string(value: unknown) {
  ensure(typeof value === "string");
  return value;
}
export function text(value: unknown) {
  const s = string(value);
  ensure(s.trim());
  return s;
}
export function flag(value: unknown) {
  ensure(typeof value === "boolean");
  return value;
}
export function count(value: unknown) {
  ensure(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}
export function numberOf(value: unknown) {
  ensure(/^[1-9]\d*$/.test(text(value)));
  return count(Number(value));
}
export function sha(value: unknown) {
  const s = text(value);
  ensure(isSha(s));
  return s;
}
export function date(value: unknown) {
  const s = text(value);
  ensure(/^\d{4}-\d\d-\d\dT/.test(s) && Number.isFinite(Date.parse(s)));
  return s;
}
export function actor(value: unknown) {
  const a = row(value);
  const keys = ["app", "user", "serviceAccount"].filter(k => a[k] !== undefined);
  ensure(keys.length === 1);
  const key = keys[0]!;
  const who = row(a[key]);
  const id = text(who.id);
  return { id, kind: key === "serviceAccount" ? "service_account" : key, login: text(who.handle || who.displayName || id), bot: key !== "user" };
}
export function segment(s: string) {
  ensure(text(s) !== "." && s !== "..");
  return encodeURIComponent(s);
}
export function repoPath(repo: string) {
  const key = repo.split("/").length === 2 ? `${HOSTS.origin.key}/${repo}` : repo;
  ensure(repoOfKey(key) === key && key.startsWith(HOSTS.origin.key + "/"), "invalid Origin repo");
  return `/repos/${pathOf(key)}`;
}

// Empty *or omitted* narrowing lists inherit every permission/repo on the installation.
// The token minter can use this same guard before signing. No token goes through the reader.
export function originGrant(repositoryIds: string[], scopes: string[]) {
  for (const values of [repositoryIds, scopes]) {
    ensure(Array.isArray(values) && values.length && values.every(v => typeof v === "string" && v.trim()), "Origin needs explicit repositories and scopes");
  }
  return { repositoryIds, scopes };
}

export function originApi(call: HostCall) {
  async function request(method: Parameters<HostCall>[0], path: string, body?: unknown) {
    if (/\/(user_)?access_tokens$/.test(path) || (body && typeof body === "object" && ("repositoryIds" in body || "scopes" in body))) {
      const grant = row(body);
      originGrant(list(grant.repositoryIds).map(text), list(grant.scopes).map(text));
    }
    const answer = await call(method, "/v1/origin" + path, body);
    const deletesRef = method === "DELETE" && path.includes("/git/refs/");
    if (answer.status !== (deletesRef ? 204 : 200)) {
      const status = answer.status;
      const message = `Origin ${method} ${path.split("?")[0]} returned HTTP ${status}`;
      throw new GhError(status === 404 ? "missing" : status === 401 || status === 403 ? "auth" : "failed", message, undefined, { status, message });
    }
    return answer.body;
  }
  const get = async (path: string) => row(await request("GET", path));
  async function page(path: string, field: string, cursor?: string) {
    const data = await get(path + (cursor ? (path.includes("?") ? "&" : "?") + "pageToken=" + encodeURIComponent(cursor) : ""));
    const next = data.nextPageToken === undefined ? undefined : string(data.nextPageToken) || undefined;
    return { items: list(data[field]).map(row), next };
  }
  async function* pages(path: string, field: string, after?: string) {
    const seen = new Set<string>();
    for (;;) {
      const { items, next } = await page(path, field, after);
      yield items;
      if (!next) return;
      ensure(!seen.has(next), "Origin repeated a page token");
      seen.add(next);
      after = next;
    }
  }
  async function all(path: string, field: string) {
    const out: Row[] = [];
    for await (const items of pages(path, field)) out.push(...items);
    return out;
  }
  async function meta(repo: string) {
    const value = await get(repoPath(repo));
    ensure(text(value.fullName).toLowerCase() === pathOf(repo).toLowerCase());
    ensure(!value.mirror, "This repo lives on GitHub. Add it from there.");
    return { defaultBranch: text(value.defaultBranch), merge: flag(value.allowMergeCommit), squash: flag(value.allowSquashMerge) };
  }
  return { request, get, page, pages, all, meta };
}
export type Api = ReturnType<typeof originApi>;

export const missing = (e: unknown) => e instanceof GhError && e.kind === "missing";
