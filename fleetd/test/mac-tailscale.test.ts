// Agents can't change the agents' Mac's Tailscale (Dec 4: an agent's `Tailscale status`, run through mac run while it
// was disconnected, started it and then left it stopped, so the Mac's simulators couldn't reach servers on the
// tailnet): in a job, fleetd's tailscale wrapper, also behind the app's own path, lets only reads through and only
// while macOS says Tailscale's VPN is connected, and refuses every other subcommand in one line.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TAILSCALE, TAILSCALE_APP } from "../src/node/mac_tool/host.ts";
import { macTailscale } from "../src/node/agents_mac/tailscale.ts";
import { tempHome } from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

/** `scutil --nc list`'s line for the app's VPN on the agents' Mac, as it read on Dec 4. */
const vpn = (state: string) => `* (${state})      78C04E03-45A6-43AB-9DB9-8DA7A056A9D1 VPN (io.tailscale.ipn.macsys) "Tailscale"                      [VPN:io.tailscale.ipn.macsys]\n`;

test("the node asks macOS to reconnect an enabled workspace VPN once, without probing the disconnected app", async () => {
  let listing = vpn("Disconnected");
  const calls: string[] = [];
  const read = macTailscale("https://devbox.example.ts.net", async (program, args) => {
    if (args[1] !== "list") calls.push([program, ...args].join(" "));
    return { code: 0, out: listing };
  }, async () => {
    calls.push("status");
    return { running: true };
  });
  expect((await read()).state).toBe("Connecting");
  expect((await read()).state).toBe("Stopped");
  expect(calls).toEqual(["/usr/sbin/scutil --nc start 78C04E03-45A6-43AB-9DB9-8DA7A056A9D1"]);
  listing = vpn("Connected");
  expect((await read()).running).toBe(true);
  listing = vpn("Disconnected");
  await read();
  expect(calls.slice(1)).toEqual(["status"]);
});

test("a non-tailnet workspace, disabled or ambiguous VPN, and competing VPN never trigger a start", async () => {
  const tailnet = "https://100.64.0.1";
  const off = vpn("Disconnected");
  for (const [hub, listing] of [
    ["https://example.org", off], [tailnet, off.slice(1)], [tailnet, off + off],
    [tailnet, off + vpn("Connected").replaceAll("io.tailscale.ipn", "other")], [tailnet, vpn("Connecting")],
  ] as const) {
    const calls: string[][] = [];
    const read = macTailscale(hub, async (_program, args) => {
      calls.push(args);
      return { code: 0, out: listing };
    }, async () => { throw new Error("must not probe the disconnected app"); });
    expect((await read()).running).toBe(false);
    expect(calls).toEqual([["--nc", "list"]]);
  }
});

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

const refused = (sub: string) =>
  `tailscale${sub ? ` ${sub}` : ""}: refused in mac run: the agents' Mac's Tailscale is the person's, and only status, ip, version, whois, ping and netcheck leave it as it is\n`;

test("every subcommand that could change it is refused in one line, connected or not, and never reaches the app", () => {
  const run = wrapper();
  for (const state of ["Connected", "Disconnected"]) {
    for (const sub of ["up", "down", "set", "login", "logout", "switch", "configure", "serve", "funnel", "cert", "file", "update", "debug", "lock", "web", "--socket=/x", ""]) {
      expect(run(state, ...(sub ? [sub, "--accept-routes"] : []))).toEqual({ out: "", err: refused(sub), code: 64 });
    }
  }
});
