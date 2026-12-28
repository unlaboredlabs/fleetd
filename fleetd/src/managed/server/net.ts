// The machines' network on a server. Each machine has one tap of its own and a /30 on it: the server's end is its
// gateway, the other address is the guest's. There is no bridge, so no machine shares a wire with another.
//
// From a machine the public internet can be reached, masqueraded, and nothing else: not another machine, not any
// port of the server itself, not a private, link-local or otherwise special range (a metadata address is one), and
// nothing over IPv6, which isn't routed. Nothing reaches a machine but answers to what it began. The server forwards
// for its machines and for nobody else.
//
// The walls are one table that names the taps by their prefix, the same whatever machines there are. They are put up
// whole in one step before the first machine starts and whenever the program looks at its machines, so there is no
// moment between two rules, and a tap is walled from the moment it exists until it is removed.
//
// A slot's addresses are used again in the end, and the kernel remembers connections for longer than a machine lives:
// an answer to the machine before would reach the one after, at once or after that one sent from the same port to the
// same place. So each time a tap is set up, before its machine starts, the kernel is made to forget every connection
// begun from that address (`conntrack -D`). None begins from it meanwhile: only the tap an address is routed to may
// send as it, and that tap has no machine yet. And a connection leaves the server from a port picked at random, so
// an answer still on its way to the machine before meets no connection of the one after, even one to the same place
// from the same port, but by that one chance in sixty thousand. A rule can't do this on every server: it needs a
// mark the kernel keeps on each connection, and a server's kernel may keep none.
import { existsSync, writeFileSync } from "node:fs";
import type { VmStart } from "../vm/hypervisor.ts";

export type Net = NonNullable<VmStart["net"]>;

/** Every tap's name begins with it. */
const TAP = "fv";
/** The machines' addresses: a /30 per slot. Private, so no machine can reach another's even by a mistake in the walls. */
const NET = "10.213";
export const SLOTS = 1 << 14;
/** Public resolvers: a machine may not ask the server or its network. */
const DNS = ["1.1.1.1", "8.8.8.8"];

/** Where no machine may go: this network, private, shared, loopback, link-local, test, multicast and reserved ranges. */
const WALLED = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4"];

const WALLS = `table inet fleetd_vms
delete table inet fleetd_vms
table inet fleetd_vms {
  set walled {
    type ipv4_addr; flags interval
    elements = { ${WALLED.join(", ")} }
  }
  chain arriving {
    type filter hook prerouting priority raw; policy accept;
    iifname "${TAP}*" meta nfproto ipv6 drop
    # Only from the address that is routed to that tap: a machine can't speak as another, or as the server.
    iifname "${TAP}*" fib saddr . iif oif missing drop
  }
  chain server {
    type filter hook input priority filter; policy accept;
    iifname "${TAP}*" drop
  }
  chain forwarded {
    type filter hook forward priority filter; policy drop;
    iifname "${TAP}*" oifname "${TAP}*" drop
    iifname "${TAP}*" ip daddr @walled drop
    iifname "${TAP}*" accept
    oifname "${TAP}*" ct state established,related accept
  }
  chain leaving {
    type nat hook postrouting priority srcnat; policy accept;
    ip saddr ${NET}.0.0/16 oifname != "${TAP}*" masquerade fully-random
  }
}
`;

/** At most 15 characters, and the same for a machine's name every time. */
export const tapOf = (name: string): string => `${TAP}${name.slice(1, 14)}`;

export interface Nets {
  /** Puts the walls up, whole and in one step. Before any machine starts; fine to repeat. */
  walls(): Promise<void>;
  /** The machine's own tap and addresses, made if they aren't there, with nothing remembered of who had them before.
   * For a machine that is about to start: one that runs would lose what it has open. */
  up(name: string, slot: number): Promise<Net>;
  /** Removes every tap but those of these machines, asked for once the taps are listed: a machine made meanwhile
   * has no tap in that list. */
  only(names: () => Iterable<string>): Promise<void>;
}

/** Runs a command to its end and gives what it printed; throws with its first line of complaint. */
async function run(argv: string[], stdin?: string): Promise<string> {
  const child = Bun.spawn(argv, { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [code, out, said] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`${argv.slice(0, 3).join(" ")}: ${said.trim().split("\n")[0] ?? code}`);
  return out;
}

/** Has the kernel forget every connection begun from an address. */
async function forget(address: string): Promise<void> {
  const child = Bun.spawn(["conntrack", "-D", "-s", address], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const [code, said] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  // It says how many there were, and ends with 1 when there was none: only its count tells that it asked the kernel.
  if (!/\b\d+ flow entries have been deleted/.test(said)) throw new Error(`conntrack -D: ${said.trim().split("\n")[0] || code}`);
}

/** The taps that are there, as the kernel lists them (/sys shows another namespace's from inside one). */
export async function taps(): Promise<string[]> {
  const all = JSON.parse(await run(["ip", "-j", "link", "show"])) as { ifname: string }[];
  return all.map((link) => link.ifname).filter((name) => name.startsWith(TAP));
}

/** With `ip`, `nft` and `conntrack`, as root. `owner`: the user the hypervisors run as, who alone may open a tap. */
export function nets(owner?: { uid: number; gid: number }): Nets {
  return {
    async walls() {
      await run(["nft", "-f", "-"], WALLS);
      writeFileSync("/proc/sys/net/ipv4/ip_forward", "1");
    },
    async up(name, slot) {
      if (!Number.isInteger(slot) || slot < 0 || slot >= SLOTS) throw new Error(`no such slot: ${slot}`);
      const tap = tapOf(name);
      const at = (host: number) => `${NET}.${slot >> 6}.${((slot & 63) << 2) + host}`;
      if (!(await taps()).includes(tap)) await run(["ip", "tuntap", "add", "dev", tap, "mode", "tap", ...(owner ? ["user", String(owner.uid), "group", String(owner.gid)] : [])]);
      const ipv6 = `/proc/sys/net/ipv6/conf/${tap}/disable_ipv6`;
      if (existsSync(ipv6)) writeFileSync(ipv6, "1");
      // Before the address is routed to this tap: what the kernel remembers of it began at the machine before.
      await forget(at(2));
      await run(["ip", "addr", "replace", `${at(1)}/30`, "dev", tap]);
      await run(["ip", "link", "set", tap, "up"]);
      return { tap, address: `${at(2)}/30`, gateway: at(1), dns: DNS };
    },
    async only(names) {
      const there = await taps();
      const kept = new Set([...names()].map(tapOf));
      for (const tap of there) if (!kept.has(tap)) await run(["ip", "link", "del", tap]);
    },
  };
}
