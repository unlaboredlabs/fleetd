import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { networkInterfaces, release, userInfo } from "node:os";
import { privateHost, validAddress, type UnlockAction, type UnlockReply } from "../../shared/mac_unlock.ts";
import { selfArgv } from "../util.ts";

async function localAddress(): Promise<UnlockReply> {
  if (process.platform !== "darwin" || process.arch !== "arm64" || parseInt(release()) < 25) return { state: "unsupported" };
  const hosts = Object.entries(networkInterfaces()).filter(([name]) => /^en\d+$/.test(name))
    .flatMap(([, addresses]) => addresses ?? []).map((address) => address.address).filter(privateHost);
  if (!hosts.length) return { state: "unreachable" };
  const listening = await new Promise<boolean>((resolve) => {
    const socket = connect(22, "127.0.0.1");
    socket.setTimeout(4000);
    socket.once("data", (bytes) => { resolve(bytes.toString().startsWith("SSH-")); socket.destroy(); });
    socket.on("error", () => resolve(false)).on("timeout", () => socket.destroy()).once("close", () => resolve(false));
  });
  if (!listening) return { state: "setup" };
  try {
    const hostKey = readFileSync("/etc/ssh/ssh_host_ed25519_key.pub", "utf8").split(/\s+/)[1] ?? "";
    const user = userInfo().username;
    const addresses = [...new Set(hosts)].map((host) => ({ host, user, hostKey }));
    if (addresses.every(validAddress)) return { state: "address", addresses };
  } catch {}
  return { state: "setup" };
}

const ipv4 = (host: string) => host.split(".").reduce((value, part) => (value << 8) | Number(part), 0);

export function onLan(host: string, interfaces = networkInterfaces()): boolean {
  return privateHost(host) && Object.values(interfaces).some((addresses) => addresses?.some((address) =>
    !address.internal && privateHost(address.address) && host !== address.address &&
    ((ipv4(host) ^ ipv4(address.address)) & ipv4(address.netmask)) === 0));
}

export function worker(command = [...selfArgv(), "mac-unlock-peer"]) {
  let pending: ((result: UnlockReply) => void) | undefined;
  const child = Bun.spawn(command, {
    stdin: "ignore", stdout: "ignore", stderr: "ignore", env: {},
    ipc(message: UnlockReply) { pending?.(message); },
  });
  return {
    closed: child.exited,
    close() { child.kill(); },
    ask(message: object): Promise<UnlockReply> {
      return new Promise((resolve) => {
        const failed = () => { child.kill(); resolve({ state: "sealed" in message ? "unknown" : "unreachable" }); };
        const timer = setTimeout(failed, 10_000);
        pending = (result) => { clearTimeout(timer); pending = undefined; resolve(result); };
        void child.exited.then(() => { clearTimeout(timer); resolve({ state: "sealed" in message ? "unknown" : "unreachable" }); });
        try { child.send(message); } catch { failed(); }
      });
    },
  };
}

export class MacUnlock {
  private current?: { scope: string; peer: ReturnType<typeof worker>; key?: string };

  constructor(private readonly spawn = worker, private readonly reachable = onLan) {}

  async run(hubId: string, action: UnlockAction | undefined, mac: boolean): Promise<UnlockReply> {
    try {
      if (!hubId || !action) return { state: "unsupported" };
      if (action.act === "address") return mac ? await localAddress() : { state: "unsupported" };
      if (mac || !action.binding) return { state: "unsupported" };
      const scope = JSON.stringify([hubId, action.binding]);
      let result: UnlockReply;
      let peer: ReturnType<typeof worker>;
      if (action.act === "answer") {
        if (this.current?.scope !== scope || !action.key || this.current.key !== action.key) return { state: "expired" };
        this.current.key = undefined;
        peer = this.current.peer;
        result = await peer.ask({ key: action.key, sealed: action.sealed });
      } else {
        if (!validAddress(action.address) || !this.reachable(action.address.host)) return { state: "unreachable" };
        this.current?.peer.close();
        peer = this.spawn();
        this.current = { scope, peer };
        void peer.closed.then(() => { if (this.current?.peer === peer) this.current = undefined; });
        result = await peer.ask({ address: action.address, pairing: action.act === "pair" });
      }
      if ("key" in result && this.current?.peer === peer) this.current.key = result.key;
      return result;
    } catch {
      return { state: "unreachable" };
    }
  }
}
