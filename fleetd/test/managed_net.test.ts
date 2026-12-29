// The walls around the machines' network (src/managed/server/net.ts), with the real `ip` and `nft` in network
// namespaces of the test's own: two machines, a server, and an internet beside it with a private neighbour and a
// metadata address behind it (test/managed_net_main.ts has the picture). It needs to be root of a namespace, which a
// user may make himself on some systems and only root on others; with neither, or without `nft` or `conntrack`, it
// can't run, and is skipped. Where it must not be, WALLS_MUST_RUN says so: CI runs it once with the programs of the
// oldest system a server has (.github/workflows/machine-image.yml), since an older `nft` reads less than a newer.
import { expect, test } from "bun:test";
import { join } from "node:path";

/** What the walls are made of, which a kernel may lack. */
const NEEDS = "table inet t { chain a { type filter hook prerouting priority raw; fib saddr . iif oif missing drop; }; chain b { type filter hook forward priority filter; ct state established,related accept; }; chain c { type nat hook postrouting priority srcnat; masquerade; }; }";
const main = join(import.meta.dir, "managed_net_main.ts");
const way = process.platform !== "linux" ? undefined : [["unshare", "-Urnm"], ["sudo", "-n", "unshare", "-nm"]].find((enter) => Bun.spawnSync([...enter, "sh", "-c", `command -v ip && echo '${NEEDS}' | nft -f - && conntrack -L`]).exitCode === 0);
if (!way && process.env.WALLS_MUST_RUN) throw new Error("no way here to be root of a network namespace with what the walls are made of");
if (!way) console.warn("managed_net.test.ts: skipped, no way here to be root of a network namespace with what the walls are made of");

test.skipIf(!way)("a machine reaches the public internet and nothing else, and nothing reaches it", () => {
  const ran = Bun.spawnSync([...way!, process.execPath, main], { stderr: "pipe" });
  expect(ran.stderr.toString()).toBe("");
  const walled = {
    internet: true,
    "other machine": false,
    "its gateway, the server": false,
    "the server's public address": false,
    "the other machine's gateway": false,
    "private neighbour": false,
    "metadata address": false,
  };
  expect(JSON.parse(ran.stdout.toString())).toEqual({
    net: { tap: "fv1111111111111", address: "10.213.0.2/30", gateway: "10.213.0.1", dns: ["1.1.1.1", "8.8.8.8"] },
    // Everything is there and routed: the server reaches it. (It and a machine don't speak over this network at all.)
    server: { internet: true, neighbour: true, metadata: true, itself: true, machine: false },
    machine: walled,
    internet: { "a machine": false },
    ipv6: { "the server to itself": true, "a machine to the server": false },
    spoofed: { "as the other machine": false, "as nobody": false, "as itself again": true },
    // Put up again, as a program started again does.
    again: walled,
    // The same machine with the walls taken away: it is they that hold.
    without: { internet: true, "other machine": true, "its gateway, the server": true, "the server's public address": true, "the other machine's gateway": true, "private neighbour": true, "metadata address": true },
    // Another table's rules that drop what a server passes on: no machine would have a way out, and the walls say it.
    stranger: {
      "the walls say": "another firewall on this server drops what it passes on, so a machine would have no way out: turn it off (ip filter FORWARD)",
      "a machine reaches the internet": false,
      "the walls are up": true,
      "with it gone, the walls say": "nothing",
    },
    // A machine that went, with an answer to it still to come: the next one isn't given its address while the kernel
    // remembers, nor the port the first left from. With the address put there by hand, the answer arrives.
    after: {
      "the next machine": {
        "the first was heard outside": true,
        "the next has another address": true,
        "the next left the server from another port": true,
        "its answer reached the next": false,
        "forgotten, the address is given again": true,
      },
      "the first's address by hand": { "the first was heard outside": true, "its answer reached the next": true },
    },
    taps: { made: ["vm1", "vm2", "vm3"], "the third is a tap": true, "after two went": ["vm1"] },
  });
}, 30_000);
