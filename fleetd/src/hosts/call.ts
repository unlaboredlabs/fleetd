import type { HostLimits } from "../hub/train/host_types.ts";

/** The installation's transport. It supplies credentials, rate limiting and read retries.
 * Never replay a mutation on an uncertain answer. Return the HTTP status even on errors,
 * with the decoded JSON (or text for a text endpoint). */
export type HostCall = ((
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
) => Promise<{ status: number; body: unknown }>) & Partial<HostLimits>;
