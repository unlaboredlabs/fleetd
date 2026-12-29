// `fleetd-server` as it runs on a server: ./cli.ts with the real parts. ./build.ts makes it one file, with the
// machine's own program and fleetd's tools for its command boxes inside, so a server needs nothing else of fleetd:
// the machine's Linux and its root come by checksum from where CI puts them, the hypervisor from its makers, and
// each counts only if its bytes are the pinned ones (./files.ts).
//
// It runs as root and needs `ip`, `nft`, `setpriv`, `poweroff`, /dev/kvm and /dev/net/tun of the server's Linux.
import { chmodSync, chownSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LINK_PORT, vms } from "../vm/hypervisor.ts";
import { HYPERVISOR, IMAGE } from "../vm/image/pins.ts";
import { cli } from "./cli.ts";
import { pinned } from "./files.ts";
import { powerOff } from "./host.ts";
import { nets } from "./net.ts";

/** Where the machine's Linux and root lie, each under its SHA-256 as its name. */
const FILES = "https://github.com/unlaboredlabs/fleetd/releases/download/managed-files";
/** Every machine's hypervisor runs as this user, whose one group is the one that may open /dev/kvm. */
const USER = "fleetd-vm";
const GROUP = "kvm";

/** The machine's program and fleetd's tools for its command boxes, as ./build.ts put them into this file. */
const inside = (name: string) => (Bun.embeddedFiles as File[]).find((file) => file.name === name);
const [code, tools] = [inside("machine.code"), inside("tools.code")];
if (!code || !tools) {
  console.error("fleetd-server: this isn't a built one. Build it: bun src/managed/server/build.ts <folder>");
  process.exit(2);
}

/** Runs a command of the server's Linux to its end and gives what it printed. */
function sh(...argv: string[]): string {
  const done = Bun.spawnSync(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  if (done.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${done.stderr.toString().trim() || `exit ${done.exitCode}`}`);
  return done.stdout.toString().trim();
}
const there = (...argv: string[]): boolean => Bun.spawnSync(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exitCode === 0;

/** One of them as a file under its own sum, beside the pinned ones. */
async function written(dir: string, file: File): Promise<string> {
  const bytes = await file.bytes();
  const path = join(dir, new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
  if (!existsSync(path)) {
    writeFileSync(`${path}.${process.pid}.part`, bytes, { mode: 0o644 });
    renameSync(`${path}.${process.pid}.part`, path);
  }
  return path;
}

cli(process.argv.slice(2), {
  self: [process.execPath],
  root: "/",
  user() {
    if (!there("getent", "group", GROUP)) sh("groupadd", "--system", GROUP);
    if (!there("id", "-u", USER)) sh("useradd", "--system", "--no-create-home", "--shell", "/usr/sbin/nologin", "--gid", GROUP, USER);
    const user = { uid: Number(sh("id", "-u", USER)), gid: Number(sh("getent", "group", GROUP).split(":")[2]) };
    // Whatever the server's Linux set up for it: that group opens it, and nobody else.
    chownSync("/dev/kvm", 0, user.gid);
    chmodSync("/dev/kvm", 0o660);
    return user;
  },
  vms(dir, user) {
    // A machine's own folder is its user's alone; the way to it is open to pass through, not to list.
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o711);
    return vms({ dir, user });
  },
  nets,
  port: LINK_PORT,
  files(dir, missing) {
    const fetched = pinned(
      dir,
      {
        hypervisor: { ...HYPERVISOR, run: true as const },
        kernel: { ...IMAGE.kernel, url: `${FILES}/${IMAGE.kernel.sha256}` },
        rootImage: { ...IMAGE.root, url: `${FILES}/${IMAGE.root.sha256}` },
      },
      missing,
    );
    // The coding programs' downloads, when this server's image holds them (../programs.ts): each machine then reads
    // them from there. Never fetched here, and no start waits for them.
    const programs = join(dir, "programs.tar");
    return async () => ({ ...(await fetched()), code: await written(dir, code), tools: await written(dir, tools), ...(existsSync(programs) ? { programs } : {}) });
  },
  powerOff,
}).then((code) => process.exit(code));
