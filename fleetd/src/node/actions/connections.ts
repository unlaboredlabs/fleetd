// The keys of the model endpoints a person added (Settings › AI & models), one file each in
// `<node home>/connections/<id>.json`, sealed to this machine and kept as the accounts' are (./accounts.ts), and their
// Test (shared/connection_probe.ts) over this machine's network.
import dns from "node:dns/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { AddressRefused, addressProblem, type Ask, probeConnection } from "../../shared/connection_probe.ts";
import { type ConnectionKey, type ConnectionProbe, keyProblem, type SessionConnection } from "../../shared/connections.ts";
import { tailnetIp } from "../../shared/tailnet.ts";
import { localTailscale } from "../../shared/tailnet_local.ts";
import { isPublic } from "../egress/index.ts";
import type { NodeBoxKey } from "../identity.ts";
import type { Fetcher } from "../sandbox/tailnet_fetch.ts";
import { applySecret, opened, readSecret } from "./accounts.ts";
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

export async function applyConnectionKey(home: string, id: string, set: { sealed?: string; endpoint: string } | undefined, boxKey: NodeBoxKey | undefined): Promise<string | undefined> {
  const problem = set === undefined ? undefined : (addressProblem(set.endpoint) ?? (set.sealed === undefined ? undefined : keyProblem(opened(set.sealed, connectionShown(id), boxKey))));
  if (problem !== undefined) throw new Error(problem);
  return applySecret(fileOf(home, id), connectionShown(id), set, boxKey);
}

type Reach = NonNullable<SessionConnection["reach"]>;

const suffixOf = (name: string | undefined) => name?.toLowerCase().replace(/\.$/u, "");

/** The IP a call to `url` goes to under `reach`: its name is looked up once, and every address it has must be allowed.
 * Each tailnet has the same address ranges, so one is the team's only while this machine is on the team's. */
async function allowedIp(url: string, reach: Reach, tailscale: typeof localTailscale): Promise<string> {
  const host = new URL(url).hostname.replace(/^\[(.*)\]$/u, "$1");
  if (reach !== "public") {
    const here = await tailscale();
    if (!here.running || !here.suffix || suffixOf(here.suffix) !== suffixOf(reach.tailnet)) throw new AddressRefused(`This machine isn't on your team's tailnet, so fleetd doesn't call ${host} from it`);
  }
  // IPv4 first: a machine without IPv6 may still be told of an IPv6 address.
  const found = isIP(host) ? [host] : (await dns.lookup(host, { all: true, order: "ipv4first" })).map((a) => a.address);
  const allowed = reach !== "public" ? tailnetIp : (ip: string) => !ip.includes("%") && isPublic(ip);
  if (found.length > 0 && found.every(allowed)) return found[0]!;
  throw new AddressRefused(
    reach !== "public"
      ? `${host} isn't on your tailnet as this machine finds it, so fleetd doesn't call it`
      : `${host} leads to a private address on this machine, and fleetd cloud calls only public addresses and your own tailnet`,
  );
}

/** A `fetch` whose connections go to `ip`, whatever the URL's name says by now; the name stays in the request, and the
 * certificate must be the name's. No proxy: it would look the name up again. */
export const fetchAt = (ip: string, ca?: string): Fetcher => (url, init) => {
  const to = new URL(url);
  const { host, hostname } = to;
  to.hostname = ip.includes(":") ? `[${ip}]` : ip;
  const tls = { ...(isIP(hostname.replace(/^\[(.*)\]$/u, "$1")) ? {} : { serverName: hostname }), ...(ca === undefined ? {} : { ca }) };
  return fetch(to.href, { ...init, headers: { ...init?.headers, Host: host }, proxy: false, tls } as unknown as RequestInit);
};

/** How this machine calls a connection's `address`, for its Test and for each call a session's relay passes on: only
 * paths under it, a redirect given back as it is, and with `reach` only to an address it allows, checked at each call.
 * Throws `AddressRefused`, whose message is the sentence to show. */
export function connectionFetch(address: string, reach?: Reach, at: (ip: string) => Fetcher = fetchAt, tailscale = localTailscale): Fetcher {
  const problem = addressProblem(address);
  if (problem !== undefined) throw new AddressRefused(problem);
  const fetcher: Fetcher = reach === undefined ? endpointFetch(address).fetcher : async (url, init) => at(await allowedIp(url, reach, tailscale))(url, init);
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
