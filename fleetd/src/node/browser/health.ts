// Whether agents can use a browser on this machine, in words a person can act on: what the node last saw as it
// installed and started Chrome, why it doesn't work, and the one command that mends it where there is one. It goes to
// the hub with each heartbeat (../hosts), and to `browser/health.json` in the node's home for `fleetd init` on this
// machine, which claims a browser only once one started.
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type BrowserHealth = {
  /** `starting`: installed, and no Chrome started yet. */
  state: "installing" | "starting" | "ready" | "failed";
  detail: string;
  /** The command that mends it. */
  fix?: string;
};

/**
 * Debian's and Ubuntu's packages with the libraries Chrome needs and a bare server lacks, and fonts to draw with;
 * site/install.sh `chrome_packages` lists the same. Ubuntu 24.04 and Debian 13 on name some of them …t64.
 */
const APT = (t64: string) =>
  `libnss3 libatk-bridge2.0-0${t64} libcups2${t64} libgbm1 libasound2${t64} libcairo2 libpango-1.0-0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libxkbcommon0 fonts-liberation fonts-noto-color-emoji`;
const DNF = "nss at-spi2-atk cups-libs mesa-libgbm alsa-lib cairo pango libXcomposite libXdamage libXfixes libXrandr libxkbcommon liberation-fonts";
const PACMAN = "nss at-spi2-core libcups mesa alsa-lib cairo pango libxcomposite libxdamage libxfixes libxrandr libxkbcommon ttf-liberation";

/** Whether this Debian or Ubuntu names its packages …t64: one of them is installed on every such machine. */
export function namesT64(info = "/var/lib/dpkg/info"): boolean {
  try {
    return readdirSync(info).some((name) => /t64(:[a-z0-9]+)?\.list$/.test(name));
  } catch {
    return false;
  }
}

/** The command that installs the libraries Chrome needs, by the machine's package manager; none for one fleetd doesn't
 * know. `sudo` where the machine has it: it does no harm to root. */
export function librariesCommand(which: (bin: string) => string | null = Bun.which, t64 = namesT64): string | undefined {
  const sudo = which("sudo") ? "sudo " : "";
  if (which("apt-get")) return `${sudo}apt-get update && ${sudo}apt-get install -y ${APT(t64() ? "t64" : "")}`;
  if (which("dnf")) return `${sudo}dnf install -y ${DNF}`;
  if (which("pacman")) return `${sudo}pacman -S --needed --noconfirm ${PACMAN}`;
  return undefined;
}

/** The library a program that didn't start was missing, as the system's loader says it. */
export const missingLibrary = (error: string): string | undefined => /error while loading shared libraries: ([^\s:]+):/.exec(error)?.[1];

/** How long until Chrome is tried again after `times` launches in a row failed with `why`: soon while a person may be
 * installing its libraries, else less and less often, five minutes at most. */
export const retryMs = (why: string, times: number) => (missingLibrary(why) ? 15_000 : Math.min(300_000, 5_000 * 2 ** (times - 1)));

/** Why Chrome doesn't start, from its launch's error. */
export function startTrouble(error: string, command = librariesCommand): BrowserHealth {
  const library = missingLibrary(error);
  if (library === undefined) return { state: "failed", detail: `Chrome doesn't start here: ${error.slice(0, 200)}` };
  const fix = command();
  return {
    state: "failed",
    detail: `Chrome doesn't start here: this machine lacks libraries it needs (${library} first)${fix ? "" : "; install them with its package manager"}`,
    ...(fix ? { fix } : {}),
  };
}

const pathOf = (home: string) => join(home, "browser", "health.json");

/** Keeps `health` for `fleetd init`, with this process's id: a node before it may have left one. */
export function writeHealth(home: string, health: BrowserHealth): void {
  try {
    const path = pathOf(home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.next`, JSON.stringify({ ...health, pid: process.pid }));
    renameSync(`${path}.next`, path);
  } catch {}
}

/** What the node running now said last; undefined when none that runs said anything. */
export function readHealth(home: string): BrowserHealth | undefined {
  try {
    const { pid, ...health } = JSON.parse(readFileSync(pathOf(home), "utf8")) as BrowserHealth & { pid: number };
    process.kill(pid, 0);
    return health;
  } catch {
    return undefined;
  }
}
