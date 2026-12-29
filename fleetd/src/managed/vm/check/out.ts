// The way out, from outside: gives one real machine a real cable and a real network behind it, with ./reach.ts as
// its program, and prints what each kind of box could and could not reach.
//
//   bun src/managed/vm/check/out.ts <folder of the built image>
//
// It needs /dev/kvm, root, and a network of its own to change: it makes the cable (a tap), passes the machine's
// packets on under its own address, and listens where a box must not get to. A container gives it all of that and
// keeps the computer's own network rules out of the way and unchanged:
//
//   docker run --rm --cap-add NET_ADMIN --device /dev/kvm --device /dev/net/tun --sysctl net.ipv4.ip_forward=1 \
//     -v "$PWD":/repo -v <image folder>:/image:ro -v "$(command -v bun)":/usr/local/bin/bun:ro -w /repo/fleetd ubuntu:24.04 \
//     sh -c 'apt-get update -qq && apt-get install -yqq iproute2 nftables >/dev/null && bun src/managed/vm/check/out.ts /image'
//
// ./run.ts needs none of this and shows the same walls between boxes; this shows them against a network that is there.
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeDisk } from "../code.ts";
import { vms } from "../hypervisor.ts";
import { doorTests } from "./programs/door.ts";
import { BESIDE, LISTENER, NEIGHBOUR, PUBLIC } from "./reach.ts";
import { CHECK_PORT, type Result } from "./walls.ts";

const MOST_MS = Number(process.env.MOST_MS ?? 240_000);
const TAP = "fleetd-check";
const [SERVER, MACHINE] = ["10.251.0.1", "10.251.0.2"];
/** Name servers anyone may ask. */
const DNS = ["1.1.1.1", "8.8.8.8"];
/** The addresses beside the machine where this listens: none a box may get to, but for the last, which anyone may. */
const HERE = [NEIGHBOUR, ...BESIDE, PUBLIC];

const image = process.argv[2];
if (!image) throw new Error("usage: out.ts <folder of the built image>");
const sh = (line: string, must = true) => {
  const ran = Bun.spawnSync(["sh", "-c", line]);
  if (must && ran.exitCode) throw new Error(`${line}: ${ran.stderr.toString().trim()}`);
};
if (readFileSync("/proc/sys/net/ipv4/ip_forward", "utf8").trim() !== "1") throw new Error("this network passes no packets on (net.ipv4.ip_forward is 0): run it as the top of this file says");

const dir = mkdtempSync(join(tmpdir(), "out-"));
const all = vms({ dir: join(dir, "vms") });
let failed = 0;
// The web door's tests of each program that has one: red when one of them didn't run.
const owed = new Set(doorTests());
let listener: ReturnType<typeof Bun.serve> | undefined;
try {
  sh(`ip tuntap add dev ${TAP} mode tap && ip addr add ${SERVER}/30 dev ${TAP} && ip link set ${TAP} up && ${HERE.map((address) => `ip addr add ${address}/32 dev lo`).join(" && ")}`);
  sh(`nft 'add table ip fleetd_check' && nft 'add chain ip fleetd_check leave { type nat hook postrouting priority 100; }' && nft 'add rule ip fleetd_check leave ip saddr ${MACHINE} masquerade'`);
  // "?to=" sends the one who asks on to another page, as a page may.
  listener = Bun.serve({
    hostname: "0.0.0.0",
    port: LISTENER,
    fetch: ({ url }) => {
      const to = new URL(url).searchParams.get("to");
      return to ? new Response(null, { status: 302, headers: { location: to } }) : new Response("the server");
    },
  });

  const [code, dataDisk] = [join(dir, "code"), join(dir, "disk")];
  await codeDisk(join(import.meta.dir, "reach.ts"), code);
  writeFileSync(dataDisk, "");
  truncateSync(dataDisk, 4 * 2 ** 30);
  await all.start({
    name: "out",
    ...{ hypervisor: join(image, "cloud-hypervisor"), kernel: join(image, "vmlinux"), rootImage: join(image, "root.squashfs"), code, dataDisk },
    ...{ memoryMb: 1536, maxMemoryMb: 1536, cpus: 2 },
    net: { tap: TAP, address: `${MACHINE}/30`, gateway: SERVER, dns: DNS },
  });
  const stream = await all.connect("out", CHECK_PORT);
  const late = setTimeout(() => stream.close(), MOST_MS);
  let [text, ended] = ["", false];
  read: for await (const chunk of stream) {
    text += Buffer.from(chunk).toString();
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
      const result = JSON.parse(text.slice(0, end)) as Result;
      text = text.slice(end + 1);
      if ((ended = result.name === "")) break read;
      if (!result.ok) failed++;
      owed.delete(result.name);
      console.log(`${result.ok ? "ok  " : "FAIL"} ${result.name}${result.why ? `\n       ${result.why}` : ""}`);
    }
  }
  clearTimeout(late);
  for (const name of ended ? owed : []) {
    failed++;
    console.log(`FAIL ${name}\n       it didn't run`);
  }
  if (!ended) {
    failed++;
    console.log(`FAIL the check in the machine: not done in time\n${readFileSync(join(dir, "vms", "out", "console"), "utf8").trim().split("\n").slice(-30).join("\n")}`);
  }
} finally {
  await all.stop("out");
  void listener?.stop(true);
  sh(`ip link del ${TAP}; ${HERE.map((address) => `ip addr del ${address}/32 dev lo`).join("; ")}; nft 'delete table ip fleetd_check'`, false);
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : "every wall held");
process.exit(failed ? 1 : 0);
