// Builds the workspace machine's image into a folder, and checks it is the one ./pins.ts names:
//
//   bun src/managed/vm/image/build.ts <folder> [--pin]
//
// The folder then holds `vmlinux`, `root.squashfs` and `cloud-hypervisor`, and for whoever publishes them what they
// are made of: `kernel.config`, `packages.txt` (each package with its version and its source's), `notices.tar` (their
// licence texts) and `inputs.txt` (each pinned download). Files already there with the pinned
// checksums are kept, so a second run costs nothing (CI keeps the folder between runs, keyed on the inputs). The
// build is ./Dockerfile, with nothing taken from this computer but the files beside it: the same inputs give the
// same bytes anywhere, and a build that gives other bytes fails here rather than reaching a server. `--pin` writes
// the new checksums to ./pins.ts instead, for a change that means to change the image.
//
// One owner for each pin: Ubuntu's day and its copy, bun, node and gh are read from the agents' computers' image
// (../../../sandbox/image/Dockerfile), so a command meets the same versions in the machine as on its computer; the
// kernel and the packages are named here; the hypervisor in ./pins.ts.
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HYPERVISOR, IMAGE } from "./pins.ts";

/** The kernel: kernel.org's long-term line, its source as released. */
const KERNEL = {
  url: "https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-6.18.71.tar.xz",
  sha256: "d11c81147c62c5e79497a5b21c53e157cc76ffca768b677f52d8433664896536",
};

/** Every file's time in the root, and the kernel's build time. */
const EPOCH = 1798416000;

/**
 * The packages of the root, each with all it needs: what a command box offers (the short fixed set; a command that
 * needs more runs on the agent's computer), then what only the machine itself uses to make boxes.
 */
const PACKAGES = [
  ...["bash", "coreutils", "curl", "dash", "diffutils", "file", "findutils", "git", "grep", "gzip", "hostname", "jq", "less"],
  ...["libstdc++6", "mawk", "ncurses-base", "ncurses-bin", "netbase", "openssh-client", "patch", "procps", "python3"],
  ...["ripgrep", "sed", "tar", "unzip", "util-linux", "xz-utils", "zip", "zstd"],
  ...["e2fsprogs", "iproute2", "mount", "nftables", "socat"],
];

const here = new URL(".", import.meta.url).pathname;

async function sum(path: string): Promise<{ sha256: string; bytes: number } | null> {
  const file = Bun.file(path);
  if (!(await file.exists())) return null;
  const hash = createHash("sha256");
  for await (const chunk of file.stream()) hash.update(chunk);
  return { sha256: hash.digest("hex"), bytes: file.size };
}

/** The pins the agents' computers' image holds, by the lines that name them there. */
async function shared(): Promise<Record<string, string>> {
  const text = await readFile(join(here, "../../../sandbox/image/Dockerfile"), "utf8");
  const one = (what: string, pattern: RegExp): string => {
    const found = pattern.exec(text)?.[1];
    if (!found) throw new Error(`the computers' image no longer names ${what}`);
    return found;
  };
  const download = (what: string, name: string): [string, string] => {
    const at = new RegExp(`(https://\\S+/${name})\\s[^\\n]*\\n[^\\n]*"([0-9a-f]{64})  `).exec(text);
    if (!at?.[1] || !at[2]) throw new Error(`the computers' image no longer names ${what}`);
    return [at[1], at[2]];
  };
  const [bunUrl, bunSum] = download("bun", "bun-linux-x64\\.zip");
  const [nodeUrl, nodeSum] = download("node", "node-v[0-9.]+-linux-x64\\.tar\\.xz");
  const [ghUrl, ghSum] = download("gh", "gh_[0-9.]+_linux_amd64\\.tar\\.gz");
  return {
    BASE: one("its base", /^FROM (ubuntu@sha256:[0-9a-f]{64})$/m),
    SNAPSHOT: one("Ubuntu's day", /snapshot\.ubuntu\.com\/ubuntu\/(\d{8}T\d{6}Z)\//),
    APT_URL: one("the day's copy", /download-file (https:\/\/\S+\/ubuntu-snapshot\.tar) /),
    APT_SHA256: one("the day's copy", /ubuntu-snapshot\.tar \S+ SHA256:([0-9a-f]{64})/),
    BUN_URL: bunUrl,
    BUN_SHA256: bunSum,
    NODE_URL: nodeUrl,
    NODE_SHA256: nodeSum,
    GH_URL: ghUrl,
    GH_SHA256: ghSum,
  };
}

async function run(argv: string[]): Promise<void> {
  const done = await Bun.spawn(argv, { stdio: ["ignore", "inherit", "inherit"] }).exited;
  if (done !== 0) throw new Error(`${argv[0]} ${argv[1]}: exit ${done}`);
}

/** Makes `dir` hold the pinned hypervisor and image. */
export async function build(dir: string, pin = false): Promise<void> {
  await mkdir(dir, { recursive: true });
  const hypervisor = join(dir, "cloud-hypervisor");
  if ((await sum(hypervisor))?.sha256 !== HYPERVISOR.sha256) {
    const got = await fetch(HYPERVISOR.url);
    if (!got.ok) throw new Error(`the hypervisor: HTTP ${got.status}`);
    await writeFile(hypervisor, new Uint8Array(await got.arrayBuffer()));
    if ((await sum(hypervisor))?.sha256 !== HYPERVISOR.sha256) throw new Error("the hypervisor is not the pinned one");
  }
  await chmod(hypervisor, 0o755);
  const made = async () => ({ kernel: await sum(join(dir, "vmlinux")), root: await sum(join(dir, "root.squashfs")) });
  const same = (now: Awaited<ReturnType<typeof made>>) =>
    now.kernel?.sha256 === IMAGE.kernel.sha256 && now.root?.sha256 === IMAGE.root.sha256;
  const args: Record<string, string> = { ...(await shared()), KERNEL_URL: KERNEL.url, KERNEL_SHA256: KERNEL.sha256 };
  const input = (name: string, pin: string): string => `${name} ${args[`${pin}_URL`]} ${args[`${pin}_SHA256`]}`;
  const inputs = [`ubuntu ${args.SNAPSHOT}`, input("linux", "KERNEL"), input("bun", "BUN"), input("node", "NODE"), input("gh", "GH")];
  await writeFile(join(dir, "inputs.txt"), `${inputs.join("\n")}\n`);
  if (!pin && same(await made())) return;
  const jobs = process.env.MAKEFLAGS?.match(/-j\s*(\d+)/)?.[1] ?? String(navigator.hardwareConcurrency);
  await run([
    ...["docker", "build", "--file", join(here, "Dockerfile"), "--output", `type=local,dest=${dir}`],
    ...Object.entries({ ...args, EPOCH, JOBS: jobs, PACKAGES: PACKAGES.join(" ") }).flatMap(([name, value]) => [
      "--build-arg",
      `${name}=${value}`,
    ]),
    join(here, ".."),
  ]);
  const now = await made();
  if (!now.kernel || !now.root) throw new Error("the build left no image");
  if (pin) {
    const path = join(here, "pins.ts");
    const text = (await readFile(path, "utf8"))
      .replace(/kernel: \{[^}]*\}/, `kernel: { sha256: "${now.kernel.sha256}", bytes: ${now.kernel.bytes} }`)
      .replace(/root: \{[^}]*\}/, `root: { sha256: "${now.root.sha256}", bytes: ${now.root.bytes} }`);
    await writeFile(path, text);
  } else if (!same(now)) {
    throw new Error(
      `the image built is not the pinned one: kernel ${now.kernel.sha256} (${now.kernel.bytes}), root ${now.root.sha256} (${now.root.bytes}). ` +
        "If the change means to change the image, run this with --pin and commit pins.ts.",
    );
  }
  console.log(`vmlinux ${now.kernel.bytes} bytes, root.squashfs ${now.root.bytes} bytes, in ${dir}`);
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: build.ts <folder> [--pin]");
  await stat(join(here, "Dockerfile"));
  await build(dir, process.argv.includes("--pin"));
}
