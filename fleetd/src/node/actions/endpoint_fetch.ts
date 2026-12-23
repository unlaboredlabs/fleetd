// How the node calls a model endpoint for a Test.
import { isRunner } from "../place/index.ts";
import { PROBE_SEC } from "../place/endpoint.ts";
import { nodeTailnet } from "../sandbox/tailnet.ts";
import { dialFetch, type Fetcher } from "../sandbox/tailnet_fetch.ts";
import { tailnetIp, tailnetName } from "../../shared/tailnet.ts";

/** How the node calls an endpoint `url` for a Test: the hub's runner isn't on the team's tailnet, so it calls a
 * tailnet address or name through the team's gateway while it is on, given the box's own check's time; elsewhere as
 * set. */
export function endpointFetch(url: string): { fetcher: Fetcher; ms?: number } {
  const t = nodeTailnet();
  if (!isRunner() || !t?.on) return { fetcher: fetch };
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[(.*)\]$/u, "$1").toLowerCase();
  } catch {
    return { fetcher: fetch };
  }
  if (!tailnetIp(host) && !tailnetName(host, t.suffix)) return { fetcher: fetch };
  return { fetcher: dialFetch((h, p) => t.dial(h, p)), ms: PROBE_SEC * 1000 };
}
