import { isTailnetHost } from "../../shared/tailnet.ts";
import { localTailscale, type LocalTailscale } from "../../shared/tailnet_local.ts";
import { ran } from "./checks.ts";

const SCUTIL = "/usr/sbin/scutil";
const service = /^\s*\*\s+\((\w+)\)\s+([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\s+VPN\s+\(io\.tailscale\.ipn\.(?:macsys|macos)\)/imu;

export function macTailscale(hub: string, exec = ran, status = localTailscale): () => Promise<LocalTailscale> {
  const workspace = URL.parse(hub);
  let restore = workspace !== null && isTailnetHost(workspace.hostname);
  return async () => {
    const listing = await exec(SCUTIL, ["--nc", "list"], undefined, 3_000);
    if (listing.code !== 0) return { running: false };
    const services = listing.out.split("\n").map((line) => service.exec(line)).filter((match) => match !== null);
    if (services.length !== 1) return { running: false };
    const [, state, id] = services[0]!;
    const shouldRestore = restore;
    restore = false;
    if (state === "Connected") {
      return status();
    }
    if (shouldRestore && state === "Disconnected" && !/\((?:Connected|Connecting)\)/u.test(listing.out)) {
      const start = await exec(SCUTIL, ["--nc", "start", id!], undefined, 3_000);
      if (start.code === 0) return { running: false, state: "Connecting" };
    }
    return { running: false, state: state === "Disconnected" ? "Stopped" : state };
  };
}
