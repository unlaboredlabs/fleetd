// Agents can't change the agents' Mac's Tailscale (Dec 4: an agent's `Tailscale status`, run through mac run while it
// was disconnected, started it and then left it stopped, so the Mac's simulators couldn't reach servers on the
// tailnet): in a job, fleetd's tailscale wrapper, also behind the app's own path, lets only reads through and only
// while macOS says Tailscale's VPN is connected, and refuses every other subcommand in one line.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Host, jobEnv, shellLine, TAILSCALE, TAILSCALE_APP } from "../src/node/mac_tool/host.ts";
import { NodeBoxKey } from "../src/node/identity.ts";
import { tempHome } from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

/** `scutil --nc list`'s line for the app's VPN on the agents' Mac, as it read on Dec 4. */
const vpn = (state: string) => `* (${state})      78C04E03-45A6-43AB-9DB9-8DA7A056A9D1 VPN (io.tailscale.ipn.macsys) "Tailscale"                      [VPN:io.tailscale.ipn.macsys]\n`;

/** The wrapper over stand-ins for the app's command (prints the line it was given) and scutil (says `state`). */
function wrapper() {
  const home = tempHome();
  cleanups.push(home.done);
  const app = join(home.dir, "Tailscale");
  writeFileSync(app, '#!/bin/sh\nfor a in "$@"; do printf "[%s]" "$a"; done\n');
  chmodSync(app, 0o755);
  const scutil = join(home.dir, "scutil");
  const state = join(home.dir, "state");
  writeFileSync(scutil, `#!/bin/sh\n[ "$*" = "--nc list" ] && cat ${state}\n`);
  chmodSync(scutil, 0o755);
  const shim = join(home.dir, "tailscale");
  writeFileSync(shim, TAILSCALE.replaceAll(TAILSCALE_APP, app).replaceAll("/usr/sbin/scutil", scutil));
  chmodSync(shim, 0o755);
  /** `listing`: scutil's lines for the Mac's VPNs, a state for Tailscale's alone. */
  return (listing: string, ...args: string[]) => {
    const lines = /^[A-Za-z]+$/u.test(listing) ? vpn(listing) : listing;
    writeFileSync(state, `Available network connection services in the current set (*=enabled):\n${lines}`);
    const r = Bun.spawnSync([shim, ...args], { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" });
    return { out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode };
  };
}

const words = (...args: string[]) => args.map((a) => `[${a}]`).join("");
const refused = (sub: string) =>
  `tailscale${sub ? ` ${sub}` : ""}: refused in mac run: the agents' Mac's Tailscale is the person's, and only status, ip, version, whois, ping and netcheck leave it as it is\n`;

test("while Tailscale is connected, its reads go to the app's command as they were", () => {
  const run = wrapper();
  for (const args of [["status"], ["status", "--json", "--peers=false"], ["ip", "-4"], ["version"], ["whois", "100.64.0.1"], ["ping", "-c", "1", "devbox"], ["netcheck"]]) {
    expect(run("Connected", ...args)).toEqual({ out: words(...args), err: "", code: 0 });
  }
});

test("every subcommand that could change it is refused in one line, connected or not, and never reaches the app", () => {
  const run = wrapper();
  for (const state of ["Connected", "Disconnected"]) {
    for (const sub of ["up", "down", "set", "login", "logout", "switch", "configure", "serve", "funnel", "cert", "file", "update", "debug", "lock", "web", "--socket=/x", ""]) {
      expect(run(state, ...(sub ? [sub, "--accept-routes"] : []))).toEqual({ out: "", err: refused(sub), code: 64 });
    }
  }
});

test("while Tailscale isn't connected, even a read is refused: the app's command would leave it stopped", () => {
  const run = wrapper();
  const said =
    "tailscale: Tailscale isn't connected on the agents' Mac, and its command would leave it stopped for every agent: the person connects it at the Mac (fleetd doctor says how)\n";
  for (const state of ["Disconnected", "Connecting", "Disconnecting", "\n"]) {
    expect(run(state, "status")).toEqual({ out: "", err: said, code: 1 });
  }
  // Another VPN connected says nothing about Tailscale's.
  const other = `* (Connected)      0A1B2C3D-0000-4000-8000-000000000001 VPN (com.wireguard.macos) "Office"                      [VPN:com.wireguard.macos]\n`;
  expect(run(vpn("Disconnected") + other, "ip")).toEqual({ out: "", err: said, code: 1 });
  expect(run(other + vpn("Connected"), "ip")).toEqual({ out: words("ip"), err: "", code: 0 });
});

test("each agent's folder on the Mac gets the wrapper, first on its jobs' PATH", () => {
  const home = tempHome();
  const host = new Host(join(home.dir, "work"), new NodeBoxKey(crypto.getRandomValues(new Uint8Array(32))));
  cleanups.push(home.done, () => (host.endJobs(), host.stop()));
  const agent = host.agent({ machineId: "devbox", projectId: "p1", taskId: "T7", threadId: "t1" });
  const shim = join(agent.dir, "bin", "tailscale");
  expect(readFileSync(shim, "utf8")).toBe(TAILSCALE);
  expect(statSync(shim).mode & 0o111).toBe(0o111);
  expect(jobEnv(agent, "/c", [], { PATH: "/usr/bin:/bin" }).PATH!.split(":")[0]).toBe(join(agent.dir, "bin"));
});

test("in a job's line, the app's command named by its path goes to the agent's wrapper too", () => {
  const argv = shellLine([TAILSCALE_APP, "up", "&&", "tailscale", "down"]);
  if (argv[0] !== "/bin/zsh") return;
  const home = tempHome();
  cleanups.push(home.done);
  const bin = join(home.dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "tailscale"), '#!/bin/sh\nprintf "wrapper"; for a in "$@"; do printf "[%s]" "$a"; done; echo\n');
  chmodSync(join(bin, "tailscale"), 0o755);
  expect(existsSync(TAILSCALE_APP)).toBe(false);
  const r = Bun.spawnSync(argv, { env: { PATH: "/usr/bin:/bin", FLEETD_MAC_PATH: bin, FLEETD_MAC_DIR: home.dir }, stdout: "pipe", stderr: "pipe" });
  expect([r.stdout.toString(), r.exitCode]).toEqual([`wrapper${words("up")}\nwrapper${words("down")}\n`, 0]);
});
