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
// an answer to the machine before would reach the one after. So a machine is given a slot only when the kernel
// remembers no connection begun from its addresses (`conntrack -L`), and none begins meanwhile: only the tap an
// address is routed to may send as it. What the kernel still remembers of a machine that went leads to an address
// nobody has, and there it keeps the port it left the server from until the kernel forgets it by itself, so no other
// connection to the same place gets that port. A rule can't tie a connection to its tap on every server: that needs
// a mark the kernel keeps on each connection, and a server's kernel may keep none.
//
// What a server passes on must get by every table's rules, not only these: where another table drops what no rule of
// its own lets by, a machine has no way out. Each time the walls go up they look for such a chain, and with one there
// they are up and say so: no machine starts until it is gone, and one that runs keeps its walls and has no way out
// meanwhile. They put no rule into a table that isn't theirs. Only a chain's policy is looked at: what its rules mean
// for a machine's packets can't be read off them, so a firewall that lets by default and drops by a rule isn't seen,
// and one that drops by default is named even where a rule of its own lets the machines by.
import { existsSync, writeFileSync } from "node:fs";
import type { VmStart } from "../vm/hypervisor.ts";

export type Net = NonNullable<VmStart["net"]>;

/** Every tap's name begins with it. */
const TAP = "fv";
/** The machines' addresses: a /30 per slot. Private, so no machine can reach another's even by a mistake in the walls. */
const NET = "10.213";
const SLOTS = 1 << 14;
/** Public resolvers: a machine may not ask the server or its network. */
const DNS = ["1.1.1.1", "8.8.8.8"];

/** Where no machine may go: this network, private, shared, loopback, link-local, test, multicast and reserved ranges. */
const WALLED = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4"];

const TABLE = "fleetd_vms";
const WALLS = `table inet ${TABLE}
delete table inet ${TABLE}
table inet ${TABLE} {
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
    ip saddr ${NET}.0.0/16 oifname != "${TAP}*" masquerade
  }
}
`;

/** At most 15 characters, and the same for a machine's name every time. */
export const tapOf = (name: string): string => `${TAP}${name.slice(1, 14)}`;

export interface Nets {
  /** Puts the walls up, whole and in one step. Before any machine starts; fine to repeat. Up, it still fails where
   * another table would drop what a machine sends. */
  walls(): Promise<void>;
  /** The machine's own tap with a slot's addresses on it, made if they aren't there: a slot that no tap has, and from
   * whose addresses the kernel remembers no connection. */
  up(name: string): Promise<Net>;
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

const at = (slot: number, host: number): string => `${NET}.${slot >> 6}.${((slot & 63) << 2) + host}`;
/** The slot an address is of, if it is a machine's. */
function slotOf(address: string): number | undefined {
  const [a, b, c, d] = address.split(".").map(Number) as [number, number, number, number];
  return `${a}.${b}` === NET && c < SLOTS >> 6 ? (c << 6) | (d >> 2) : undefined;
}

/** The machines' addresses from which the kernel remembers a connection: each line it lists begins with where the
 * connection began. */
async function remembered(): Promise<string[]> {
  const child = Bun.spawn(["conntrack", "-L", "-s", `${NET}.0.0/16`], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, out, said] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  // Its count tells that it asked the kernel and was answered.
  if (code !== 0 || !/\b\d+ flow entries have been shown/.test(said)) throw new Error(`conntrack -L: ${said.trim().split("\n")[0] || code}`);
  return out.split("\n").flatMap((line) => line.match(/\bsrc=(\S+)/)?.[1] ?? []);
}

/** The chains of other tables that drop what the server passes on unless a rule of their own lets it by. Those of
 * IPv4 (`ip`, `inet`): a machine sends nothing else. */
async function dropping(): Promise<string[]> {
  const { nftables } = JSON.parse(await run(["nft", "-j", "list", "chains"])) as { nftables: { chain?: { family: string; table: string; name: string; hook?: string; policy?: string } }[] };
  return nftables.flatMap(({ chain }) => {
    if (chain?.hook !== "forward" || chain.policy !== "drop" || !["ip", "inet"].includes(chain.family)) return [];
    return chain.family === "inet" && chain.table === TABLE ? [] : `${chain.family} ${chain.table} ${chain.name}`;
  });
}

/** The taps that are there, as the kernel lists them (/sys shows another namespace's from inside one). */
export async function taps(): Promise<string[]> {
  const all = JSON.parse(await run(["ip", "-j", "link", "show"])) as { ifname: string }[];
  return all.map((link) => link.ifname).filter((name) => name.startsWith(TAP));
}

/** With `ip`, `nft` and `conntrack`, as root. `owner`: the user the hypervisors run as, who alone may open a tap. */
export function nets(owner?: { uid: number; gid: number }): Nets {
  let turn: Promise<unknown> = Promise.resolve();
  return {
    async walls() {
      await run(["nft", "-f", "-"], WALLS);
      writeFileSync("/proc/sys/net/ipv4/ip_forward", "1");
      const others = await dropping();
      if (others.length > 0) throw new Error(`another firewall on this server drops what it passes on, so a machine would have no way out: turn it off (${others.join(", ")})`);
    },
    up(name) {
      // One at a time: the next sees the slot this one took.
      const net = turn.then(async (): Promise<Net> => {
        const tap = tapOf(name);
        const links = JSON.parse(await run(["ip", "-j", "addr", "show"])) as { ifname: string; addr_info?: { local: string }[] }[];
        const taken = new Set<number>();
        let slot: number | undefined;
        for (const link of links) {
          for (const { local } of link.addr_info ?? []) {
            const its = slotOf(local);
            if (its === undefined) continue;
            taken.add(its);
            if (link.ifname === tap) slot = its;
          }
        }
        if (slot === undefined) {
          for (const address of await remembered()) taken.add(slotOf(address) ?? -1);
          for (slot = 0; taken.has(slot); slot++);
          if (slot >= SLOTS) throw new Error("no address is free for a machine");
          if (!links.some((link) => link.ifname === tap)) await run(["ip", "tuntap", "add", "dev", tap, "mode", "tap", ...(owner ? ["user", String(owner.uid), "group", String(owner.gid)] : [])]);
          const ipv6 = `/proc/sys/net/ipv6/conf/${tap}/disable_ipv6`;
          if (existsSync(ipv6)) writeFileSync(ipv6, "1");
          await run(["ip", "addr", "replace", `${at(slot, 1)}/30`, "dev", tap]);
        }
        await run(["ip", "link", "set", tap, "up"]);
        return { tap, address: `${at(slot, 2)}/30`, gateway: at(slot, 1), dns: DNS };
      });
      turn = net.catch(() => {});
      return net;
    },
    async only(names) {
      const there = await taps();
      const kept = new Set([...names()].map(tapOf));
      for (const tap of there) if (!kept.has(tap)) await run(["ip", "link", "del", tap]);
    },
  };
}
