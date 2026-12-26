import type { TailnetState } from "fleetd/contracts";
import type { Tx } from "../area.ts";
import { tailnetSeen } from "../plugs/frame.ts";
import { onTailnet } from "./wire.ts";
import { tsName } from "./public_dns.ts";

/** A tailnet: whether it is connected, its name, and the names shared into it. */
export type TailnetSeen = { state: TailnetState; suffix: string | undefined; shared?: string[] };

/** The team's tailnet as its gateway shows it: its name only while that is connected or starting. */
export async function shownIn(tx: Tx): Promise<TailnetSeen> {
  const last = await lastIn(tx);
  return last.state.status === "connected" || last.state.status === "starting" ? last : { state: last.state, suffix: undefined, shared: [] };
}

/** …with the name it last had, also while the gateway failed or waits for a sign-in: the team's own computers are on
 * that tailnet all the same. None before the first connection and once Tailscale is disconnected. */
export const lastIn = (tx: Tx): Promise<TailnetSeen> => tailnetSeen(tx);

export function destination(host: string, { state, suffix, shared }: TailnetSeen): "public" | "funnel" | "tailnet" {
  if (!onTailnet(host, suffix)) return "public";
  const name = host.toLowerCase().replace(/\.$/u, "");
  if (!tsName(host)) return "tailnet";
  const own = suffix?.toLowerCase().replace(/\.$/u, "");
  if (state.status !== "off" && (!own || name === own || name.endsWith(`.${own}`) || shared?.includes(name))) return "tailnet";
  return "funnel";
}

export function modelDestination(url: URL, connection: TailnetSeen) {
  const route = destination(url.hostname, connection);
  if (route === "funnel" && url.protocol !== "https:") throw new Error("A public Tailscale endpoint must use https://");
  return route;
}
