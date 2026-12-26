// What a page or route a browser meets reads of its request and answers with: its body, its cookies, a way on.
import { createHash } from "node:crypto";
import type { Service } from "../area.ts";
import { webOrigin } from "./origin.ts";

/** A secret as a row keeps it: its SHA-256. */
export const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** On to `location`, telling it nothing of where the browser came from. */
export const go = (location: string, headers: Record<string, string> = {}) => new Response(null, { status: 302, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer", ...headers } });

/**
 * The cookies of the web app's host, and how one is set. On https, `__Host-` and Secure; a local build on loopback http
 * has neither, which a browser wouldn't keep there.
 */
export function cookies(service: Service) {
  const secure = webOrigin(service.config).startsWith("https://");
  const attributes = `Path=/; HttpOnly${secure ? "; Secure" : ""}`;
  const named = (name: string) => `${secure ? "__Host-" : ""}${name}`;
  return {
    /** A cookie's name as this host's browser keeps it. */
    named,
    /** A GitHub connect's own (src/github/web.ts), which must come back on GitHub's redirect. */
    github: named("fleetd_github"),
    /** Which Google connect this browser is on (src/google/browser.ts): it too comes back on a redirect. */
    google: named("fleetd_google"),
    /** Strict for one only the host's own pages send; Lax for one that must come back on a redirect. */
    set: (name: string, value: string, maxAgeSeconds: number, sameSite: "Strict" | "Lax") => `${name}=${value}; ${attributes}; SameSite=${sameSite}; Max-Age=${maxAgeSeconds}`,
    clear: (name: string) => `${name}=; ${attributes}; SameSite=Lax; Max-Age=0`,
  };
}

/** The first cookie of that name the request carries. */
export function cookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}

/** The request's body, read as it comes and refused past `max` bytes: undefined then. */
export async function body(request: Request, max: number): Promise<Uint8Array | undefined> {
  if (Number(request.headers.get("content-length") ?? "0") > max) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
