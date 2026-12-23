// The keys of the model endpoints a person added (Settings › AI & models), one file each in
// `<node home>/connections/<id>.json`, sealed to this machine and kept as the accounts' are (./accounts.ts), and their
// Test (shared/connection_probe.ts) over this machine's network.
import { join } from "node:path";
import { AddressRefused, addressProblem, type Ask, probeConnection } from "../../shared/connection_probe.ts";
import type { ConnectionKey, ConnectionProbe } from "../../shared/connections.ts";
import type { NodeBoxKey } from "../identity.ts";
import type { Fetcher } from "../sandbox/tailnet_fetch.ts";
import { applySecret, readSecret } from "./accounts.ts";
import { endpointFetch } from "./endpoint_fetch.ts";

const DIR = "connections";

/** What errors call the key of a connection: the hub, which knows its name, shows its own words. */
export const connectionShown = (id: string) => `key for the endpoint ${id}`;

function fileOf(home: string, id: string): string {
  if (!/^[a-z0-9]{8}$/u.test(id)) throw new Error("not an endpoint's id");
  return join(home, DIR, `${id}.json`);
}

/** The connection's key and the address it goes to, read at each call: a replaced key works in a running session, a
 * removed one stops it. Undefined when this machine holds none. */
export function connectionKey(home: string, id: string): ConnectionKey | undefined {
  const held = readSecret(fileOf(home, id), connectionShown(id));
  return held?.endpoint === undefined ? undefined : { value: held.value, endpoint: held.endpoint };
}

export function applyConnectionKey(home: string, id: string, set: { sealed?: string; endpoint: string } | undefined, boxKey: NodeBoxKey | undefined): string | undefined {
  const problem = set === undefined ? undefined : addressProblem(set.endpoint);
  if (problem !== undefined) throw new Error(problem);
  return applySecret(fileOf(home, id), connectionShown(id), set, boxKey);
}

/** How this machine calls a connection's `address`, for its Test and for each call a session's relay passes on: only
 * paths under it, a redirect given back as it is. Throws `AddressRefused`, whose message is the sentence to show. */
export function connectionFetch(address: string): Fetcher {
  const problem = addressProblem(address);
  if (problem !== undefined) throw new AddressRefused(problem);
  const { fetcher } = endpointFetch(address);
  return (url, init) => {
    if (!url.startsWith(`${address}/`)) throw new AddressRefused("That isn't a path of this endpoint");
    return fetcher(url, { ...init, redirect: "manual" });
  };
}

/** The most of an answer a Test reads: a list of thousands of models is about a megabyte. */
const ANSWER_MAX = 16 << 20;

async function textOf(response: Response): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of response.body ?? []) {
    size += part.byteLength;
    if (size > ANSWER_MAX) throw new Error("its answer is too long");
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}

export function testConnection(address: string, key: string | undefined, model: string | undefined): Promise<ConnectionProbe> {
  const ask: Ask = async (url, { timeoutMs, ...init }) => {
    const response = await connectionFetch(address)(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { status: response.status, text: await textOf(response) };
  };
  return probeConnection(ask, { address, ...(key === undefined ? {} : { key }), ...(model === undefined ? {} : { model }) });
}
