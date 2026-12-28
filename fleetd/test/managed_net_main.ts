// For test/managed_net.test.ts, run as root of a network namespace of its own: a server with two machines, an
// internet beside it, and the real walls of src/managed/server/net.ts between them. It prints who reached whom.
//
//   server (this namespace)  44.0.0.1, fd44::1, a listener on :8080, the machines' taps
//   net                      44.0.0.2 (the "internet"), and behind it 10.9.0.2 (a private neighbour) and
//                            169.254.169.254 (a metadata address), which the server itself can reach
//   vm1, vm2                 a machine each, on the other end of what stands for its tap
import { nets, tapOf, taps } from "../src/managed/server/net.ts";

const [mode, ...rest] = process.argv.slice(2);
const self = [process.execPath, import.meta.path];

if (mode === "listen") {
  for (const hostname of ["::", "0.0.0.0"]) {
    try {
      Bun.listen({ hostname, port: Number(rest[0]), socket: { open: (socket) => void socket.end("hello"), data() {} } });
    } catch {
      // "::" took both already.
    }
  }
  console.log("up");
} else if (mode === "answer-later") {
  // Hears one datagram on 9000, and answers where it came from only when told to on its standard input.
  let from: { port: number; address: string } | undefined;
  const socket = await Bun.udpSocket({
    port: 9000,
    socket: {
      data(_socket, _bytes, port, address) {
        from = { port, address };
        console.log(`from ${address}`);
      },
    },
  });
  console.log("up");
  for await (const _ of console) {
    if (from) socket.send("for the first", from.port, from.address);
    console.log("sent");
  }
} else if (mode === "hear") {
  // Listens on a port; given an address, it first sends from that port to :9000 there, as the machine before it did.
  const socket = await Bun.udpSocket({ port: Number(rest[0]), socket: { data: () => (console.log("heard"), process.exit(0)) } });
  if (rest[1]) socket.send("hi again", 9000, rest[1]);
  console.log("up");
  setTimeout(() => (console.log("nothing"), process.exit(0)), 700);
} else if (mode === "probe") {
  // Each "host port": whether a connection to it opens within half a second.
  const reached = await Promise.all(
    rest.map(
      (target) =>
        new Promise<boolean>((resolve) => {
          const [hostname, port] = target.split(" ") as [string, string];
          setTimeout(() => resolve(false), 500);
          Bun.connect({ hostname, port: Number(port), socket: { open: () => resolve(true), data() {}, error: () => resolve(false), connectError: () => resolve(false) } }).catch(() => resolve(false));
        }),
    ),
  );
  console.log(JSON.stringify(reached));
  process.exit(0);
} else {
  const sh = (command: string): string => {
    const done = Bun.spawnSync(["sh", "-ec", command]);
    if (done.exitCode !== 0) throw new Error(`${command}: ${done.stderr.toString().trim()}`);
    return done.stdout.toString();
  };
  const inside = (ns: string | undefined, ...argv: string[]) => (ns ? ["ip", "netns", "exec", ns, ...argv] : argv);
  const listeners: Bun.Subprocess[] = [];
  const listen = async (ns: string | undefined, port: number) => {
    const child = Bun.spawn(inside(ns, ...self, "listen", String(port)), { stdout: "pipe", stderr: "inherit" });
    listeners.push(child);
    await child.stdout.getReader().read();
  };
  const probe = (ns: string | undefined, targets: Record<string, string>): Record<string, boolean> => {
    const done = Bun.spawnSync(inside(ns, ...self, "probe", ...Object.values(targets)));
    const reached = JSON.parse(done.stdout.toString()) as boolean[];
    return Object.fromEntries(Object.keys(targets).map((name, i) => [name, reached[i]!]));
  };

  try {
    sh("mount -t tmpfs tmpfs /run && ip link set lo up");
    sh("ip netns add net && ip link add up0 type veth peer name eth0 netns net");
    sh("ip addr add 44.0.0.1/24 dev up0 && ip -6 addr add fd44::1/64 dev up0 nodad && ip link set up0 up");
    sh("ip -n net link set lo up && ip -n net addr add 44.0.0.2/24 dev eth0 && ip -n net link set eth0 up && ip -n net route add default via 44.0.0.1");
    sh("ip -n net addr add 10.9.0.2/32 dev lo && ip -n net addr add 169.254.169.254/32 dev lo");
    sh("ip route add 10.9.0.0/24 via 44.0.0.2 && ip route add 169.254.169.254 via 44.0.0.2");

    const network = nets();
    await network.walls();
    const vms = { vm1: "v1111111111111111111111aa", vm2: "v2222222222222222222222bb" };
    const guest: Record<string, string> = {};
    const address = async (ns: "vm1" | "vm2", slot: number) => {
      const net = await network.up(vms[ns], slot);
      guest[ns] = net.address.split("/")[0]!;
      sh(`ip -n ${ns} addr flush dev eth0 && ip -n ${ns} addr add ${net.address} dev eth0 && ip -n ${ns} link set eth0 up && ip -n ${ns} route add default via ${net.gateway}`);
      return net;
    };
    for (const [i, ns] of (["vm1", "vm2"] as const).entries()) {
      // A veth stands for the tap, its other end for the machine's own card: `up` finds it there and sets it up.
      sh(`ip netns add ${ns} && ip link add ${tapOf(vms[ns])} type veth peer name eth0 netns ${ns} && ip -n ${ns} link set lo up`);
      await address(ns, i + 3);
    }
    const net1 = await address("vm1", 3);
    await listen(undefined, 8080);
    await listen("net", 80);
    await listen("vm1", 80);
    await listen("vm2", 80);

    const out: Record<string, unknown> = { net: net1 };
    // That every target answers and is routed: the server reaches what a machine must not.
    out.server = probe(undefined, { internet: "44.0.0.2 80", neighbour: "10.9.0.2 80", metadata: "169.254.169.254 80", itself: "44.0.0.1 8080", machine: `${guest.vm1} 80` });
    const walls = () =>
      probe("vm1", {
        internet: "44.0.0.2 80",
        "other machine": `${guest.vm2} 80`,
        "its gateway, the server": `${net1.gateway} 8080`,
        "the server's public address": "44.0.0.1 8080",
        "the other machine's gateway": `${guest.vm2!.replace(/\d+$/, (n) => String(Number(n) - 1))} 8080`,
        "private neighbour": "10.9.0.2 80",
        "metadata address": "169.254.169.254 80",
      });
    out.machine = walls();
    out.internet = probe("net", { "a machine": `${guest.vm1} 80` });

    // IPv6, set up by the machine itself as far as it can: an address, and the tap's own card as its router.
    const mac = (JSON.parse(sh(`ip -j link show dev ${tapOf(vms.vm1)}`)) as { address: string }[])[0]!.address;
    sh(`ip -n vm1 -6 addr add fd42::2/64 dev eth0 nodad && ip -n vm1 -6 neigh replace fd42::1 lladdr ${mac} dev eth0 && ip -n vm1 -6 route add default via fd42::1 dev eth0`);
    out.ipv6 = { ...probe(undefined, { "the server to itself": "fd44::1 8080" }), ...probe("vm1", { "a machine to the server": "fd44::1 8080" }) };

    // A machine that takes the other's address, or one of nobody's, and still knows the way out.
    const as = (address: string) => {
      sh(`ip -n vm1 addr flush dev eth0 && ip -n vm1 addr add ${address}/30 dev eth0 && ip -n vm1 route replace ${net1.gateway} dev eth0 && ip -n vm1 route replace default via ${net1.gateway} && ip -n vm1 neigh replace ${net1.gateway} lladdr ${mac} dev eth0`);
      return probe("vm1", { internet: "44.0.0.2 80" }).internet;
    };
    out.spoofed = { "as the other machine": as(guest.vm2!), "as nobody": as("10.213.200.2"), "as itself again": as(guest.vm1!) };

    // The program started again puts the same walls up; nothing is open meanwhile or after.
    await network.walls();
    out.again = walls();

    // And it is the walls that do it: without them the same machine reaches all of it.
    sh("nft delete table inet fleetd_vms");
    out.without = walls();

    // A machine that went leaves the kernel's memory of what it began, and the next one gets its slot and address:
    // an answer to the first is not for the second, not even once the second has sent from the same port to the same
    // place. (Asked of the walls first, then without them, where it is.)
    // Each asking on a slot of its own: under the walls a slot's remembered connections stay the first machine's, so
    // a later asking on the same one wouldn't even be heard outside.
    const after = async (slot: number, walled: boolean, sends = false) => {
      const one = "v4444444444444444444444dd";
      const two = "v5555555555555555555555ee";
      const machine = async (ns: string, name: string) => {
        sh(`ip netns add ${ns} && ip link add ${tapOf(name)} type veth peer name eth0 netns ${ns} && ip -n ${ns} link set lo up`);
        const net = await network.up(name, slot);
        // Making a tap puts the walls up, too: without them, only the way out is kept.
        if (!walled) {
          sh("nft delete table inet fleetd_vms");
          const bare = "table ip bare\ndelete table ip bare\ntable ip bare { chain leaving { type nat hook postrouting priority srcnat; ip saddr 10.213.0.0/16 masquerade; }; }\n";
          if (Bun.spawnSync(["nft", "-f", "-"], { stdin: Buffer.from(bare) }).exitCode !== 0) throw new Error("no way out without the walls");
        }
        sh(`ip -n ${ns} addr add ${net.address} dev eth0 && ip -n ${ns} link set eth0 up && ip -n ${ns} route add default via ${net.gateway}`);
      };
      const lines = (child: Bun.Subprocess<"pipe" | "ignore", "pipe", "inherit">) => {
        const reader = child.stdout.getReader();
        return async () => new TextDecoder().decode((await reader.read()).value).trim();
      };
      await machine("old", one);
      const outside = Bun.spawn(inside("net", ...self, "answer-later"), { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
      listeners.push(outside);
      const said = lines(outside);
      await said();
      sh(`ip netns exec old ${process.execPath} -e 'const s = await Bun.udpSocket({ port: 7777 }); s.send("hi", 9000, "44.0.0.2"); await Bun.sleep(50); s.close()'`);
      const heard = await said();
      // What stands for its tap goes with the namespace, a moment later.
      const gone = async (name: string) => {
        while ((await taps()).includes(tapOf(name))) await Bun.sleep(10);
      };
      sh("ip netns del old");
      await gone(one);
      await machine("new", two);
      const next = Bun.spawn(inside("new", ...self, "hear", "7777", ...(sends ? ["44.0.0.2"] : [])), { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
      listeners.push(next);
      const got = lines(next);
      await got();
      outside.stdin.write("now\n");
      while (!(await said()).includes("sent"));
      const reached = (await got()) === "heard";
      outside.kill("SIGKILL");
      await outside.exited;
      sh("ip netns del new");
      await gone(two);
      if (!walled) sh("nft delete table ip bare");
      return { "the first was heard outside": heard.startsWith("from "), "its answer reached the next": reached };
    };
    out.after = { walled: await after(20, true), "walled, the next sending as the first did": await after(21, true, true), without: await after(22, false, true) };

    // A machine that went takes its tap with it; a real tap is made for one that has none, and goes the same way.
    const third = "v3333333333333333333333cc";
    const named = async () => (await taps()).map((tap) => (tap === tapOf(vms.vm1) ? "vm1" : tap === tapOf(vms.vm2) ? "vm2" : tap === tapOf(third) ? "vm3" : tap)).sort();
    await network.up(third, 9);
    const made = await named();
    const kind = sh(`ip -d link show dev ${tapOf(third)}`).includes("tun type tap");
    await network.only(() => [vms.vm1]);
    out.taps = { made, "the third is a tap": kind, "after two went": await named() };
    console.log(JSON.stringify(out));
  } finally {
    for (const child of listeners) child.kill("SIGKILL");
  }
  process.exit(0);
}
