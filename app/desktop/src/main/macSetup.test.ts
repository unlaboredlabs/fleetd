import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MacJoin } from "../shared/macSetup";
import type { CallOutcome } from "../shared/hub";
import { appChecks, repair } from "./macPermissions";
import { APP_BEHIND, joinMac, MacSetup, redeemMac, signedInPorts, type MacSetupPorts } from "./macSetup";

const BUILD = new TextEncoder().encode("#!/bin/sh\necho fleetd\n");
const SUM = createHash("sha256").update(BUILD).digest("hex");
const ANSWER = { hubUrl: "http://devbox.example.ts.net:4790", hubName: "devbox", machineId: "mac", token: "fle_token", expiresAt: "2099-01-01T00:00:00.000Z", version: "0.9.0", existing: false };
const TAILSCALE = JSON.stringify({
  Peer: {
    a: { DNSName: "devbox.example.ts.net.", Online: true },
    b: { DNSName: "phone.example.ts.net.", Online: true },
    c: { DNSName: "old.example.ts.net.", Online: false },
  },
});

const homes: string[] = [];

it("checks notification authorization separately from LAN reachability and never asks for unnecessary grants", () => {
  expect(appChecks(ANSWER.hubUrl, true, 2).map((row) => row.id)).toEqual(["automation", "notifications"]);
  expect(appChecks("http://192.168.1.1", false, 1).map((row) => row.state)).toEqual(["ok", "warn", "warn"]);
  expect(appChecks("http://devbox.local", true, 2).every((row) => row.state === "ok")).toBe(true);
  expect(appChecks("https://10.example.com", false, 2).some((row) => row.id === "local_network")).toBe(false);
});

it("opens fixed system panes and returns cancelled native repairs as failures", async () => {
  const { p, ran, opened } = ports({ exit: 1, output: "Cancelled" });
  await repair(p, "local_network");
  expect(opened).toEqual(["x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork"]);
  expect(await repair(p, "developer")).toEqual({ ok: false, failure: { message: "Cancelled" } });
  expect(ran[0]?.file).toBe("/usr/bin/osascript");
  expect(ran[0]?.args.join(" ")).toContain("quoted form of account");
});
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * A temp fleetd dir, hubs that answer at `hubs` (each with what its /pair/mac says), a tailnet, release files, and a
 * CLI that exits as `exit` says.
 */
function ports(
  over: {
    hubs?: Record<string, (body: { code: string; fingerprint?: string }) => Response>;
    known?: string[];
    tailnet?: string;
    exit?: number;
    output?: string;
    node?: object;
    /** What the hub's /healthz says it runs. */
    hubVersion?: string;
    /** What the edge release's release.json says it holds. */
    edgeHolds?: string;
    role?: "admin" | "member" | "unknown";
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleetd-mac-"));
  homes.push(dir);
  if (over.node !== undefined) {
    fs.mkdirSync(path.join(dir, "node"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node", "node.json"), JSON.stringify(over.node));
  }
  const hubs = over.hubs ?? { "http://devbox.example.ts.net:4790": () => json(200, ANSWER) };
  const ran: Array<{ file: string; args: ReadonlyArray<string> }> = [];
  const traded: string[] = [];
  const opened: string[] = [];
  const fetched: string[] = [];
  const updates: string[] = [];
  const roles: string[] = [];
  const p: MacSetupPorts = {
    fetch: (url, init) => {
      const origin = new URL(url).origin;
      const answer = hubs[origin];
      if (answer === undefined) return Promise.reject(new TypeError("fetch failed"));
      if (url.endsWith("/healthz")) return Promise.resolve(json(200, { ok: true, version: over.hubVersion ?? "0.9.0", protocol: 1 }));
      traded.push(origin);
      return Promise.resolve(answer(JSON.parse(init.body as string) as { code: string }));
    },
    download: (url) => {
      fetched.push(url);
      if (url.endsWith("/release.json")) return Promise.resolve(new TextEncoder().encode(JSON.stringify({ channel: "edge", cliVersion: over.edgeHolds })));
      return Promise.resolve(url.endsWith("/SHA256SUMS") ? new TextEncoder().encode(`${SUM}  fleetd-bun-darwin-arm64\n`) : BUILD);
    },
    run: (file, args) => {
      ran.push({ file, args });
      return Promise.resolve({ code: over.exit ?? 0, output: over.output ?? "joined\n" });
    },
    fleetdDir: dir,
    fingerprint: () => Promise.resolve("f".repeat(64)),
    baseOverride: undefined,
    platform: "darwin",
    arch: "arm64",
    knownHubs: () => over.known ?? [],
    tailscaleStatus: () => Promise.resolve(over.tailnet ?? TAILSCALE),
    readFile: (file) =>
      Promise.resolve(fs.existsSync(file) ? { text: fs.readFileSync(file, "utf8"), writtenAt: fs.statSync(file).mtimeMs } : undefined),
    openPane: (url) => {
      opened.push(url);
      return Promise.resolve();
    },
    now: () => Date.now(),
    hubRole: (hub) => {
      roles.push(hub);
      return Promise.resolve(over.role ?? "unknown");
    },
    updateHub: (hub) => {
      updates.push(hub);
      return Promise.resolve({ ok: true });
    },
    disk: () => Promise.resolve({ freeBytes: 182e9, totalBytes: 994e9 }),
  };
  return { p, dir, ran, traded, opened, fetched, updates, roles };
}

describe("trading the code", () => {
  it("finds the hub on the tailnet and trades the code with this Mac's fingerprint, keeping the token from the page", async () => {
    let sent: { code: string; fingerprint?: string } | undefined;
    const { p } = ports({ hubs: { "http://devbox.example.ts.net:4790": (body) => ((sent = body), json(200, ANSWER)) } });
    const { outcome, pending } = await redeemMac(p, { code: "123 456" });
    expect(outcome).toEqual({ ok: true, found: { hubUrl: ANSWER.hubUrl, hubName: "devbox", machineId: "mac", existing: false, here: { kind: "none", fingerprint: "f".repeat(64) } } });
    expect(JSON.stringify(outcome)).not.toContain("fle_token");
    expect(pending?.token).toBe("fle_token");
    expect(sent).toEqual({ code: "123456", fingerprint: "f".repeat(64) });
  });

  it("sends the code to one hub only: found several, it lists them for the person to pick, sending none", async () => {
    const wrong = () => json(401, { code: "pair_code_invalid", message: "that code isn't open on this workspace", fix: "Get a new code." });
    const hubs = { "http://lan-hub:4790": () => json(200, ANSWER), "http://devbox.example.ts.net:4790": () => json(200, ANSWER) };
    const { p, traded } = ports({ known: ["http://lan-hub:4790"], hubs });
    const several = await redeemMac(p, { code: "123456" });
    expect(several.outcome).toMatchObject({ ok: false, failure: { field: "hub", choices: ["http://lan-hub:4790", "http://devbox.example.ts.net:4790"] } });
    expect(several.pending).toBeUndefined();
    expect(traded).toEqual([]);
    // The one picked gets it, and no other.
    expect((await redeemMac(p, { code: "123456", hub: "http://devbox.example.ts.net:4790" })).outcome.ok).toBe(true);
    expect(traded).toEqual(["http://devbox.example.ts.net:4790"]);
    // One hub found is the hub: a wrong code there says so, and goes nowhere else.
    const one = ports({ hubs: { "http://devbox.example.ts.net:4790": wrong } });
    expect((await redeemMac(one.p, { code: "123456" })).outcome).toEqual({ ok: false, failure: { message: "That code isn't open on this workspace.", fix: "Get a new code.", field: "code" } });
    expect(one.traded).toEqual(["http://devbox.example.ts.net:4790"]);
  });

  it("trades nothing on a Mac that runs a hub, or for a code that isn't six digits", async () => {
    const { p, dir, traded } = ports();
    expect((await redeemMac(p, { code: "12345" })).outcome).toMatchObject({ ok: false, failure: { field: "code" } });
    fs.mkdirSync(path.join(dir, "hub"), { recursive: true });
    fs.writeFileSync(path.join(dir, "hub", "hub.sqlite"), "");
    expect(JSON.stringify((await redeemMac(p, { code: "123456" })).outcome)).toContain("runs a fleetd workspace");
    expect(traded).toEqual([]);
  });
});

describe("joining as the agents' Mac", () => {
  const pending = (over: object = {}) => ({ found: { hubUrl: ANSWER.hubUrl, hubName: "devbox", machineId: "mac", existing: false, here: { kind: "none" as const }, ...over }, token: "fle_token", version: "0.9.0", expiresAt: ANSWER.expiresAt });

  it("installs the hub's build and runs the CLI's join with --mac, and --rejoin when it replaces a node", async () => {
    const { p, dir, ran } = ports();
    const seen: MacJoin[] = [];
    const end = await joinMac(p, pending(), (j) => seen.push(j));
    expect(end.state).toBe("done");
    expect(end.steps.map((s) => s.state)).toEqual(["done", "done", "done", "done"]);
    expect(ran).toEqual([{ file: path.join(dir, "bin", "fleetd"), args: ["init", "--join", ANSWER.hubUrl, "--code", "fle_token", "--machine-id", "mac", "--mac"] }]);
    expect(seen.some((j) => j.state === "running")).toBe(true);
    await joinMac(p, pending({ existing: true }), () => undefined);
    expect(ran[1]?.args.at(-1)).toBe("--rejoin");
    await joinMac(p, pending({ here: { kind: "node", machineId: "studio", hub: "http://other:4790" } }), () => undefined);
    expect(ran[2]?.args.at(-1)).toBe("--rejoin");
  });

  it("joins once at a time, and keeps an unspent code for another try", async () => {
    const { p } = ports();
    const setup = new MacSetup({ ...p, download: () => Promise.reject(new Error("offline")) }, () => undefined);
    expect((await setup.join()).failure?.message).toContain("no code");
    expect((await setup.redeem({ code: "123456" })).ok).toBe(true);
    const first = setup.join();
    expect(setup.join()).toBe(first);
    expect(await first).toMatchObject({ state: "failed", retry: true });
    expect((await setup.join()).state).toBe("failed");
  });
});

describe("Stop being the agents' Mac", () => {
  const node = { enrolled: true, agentsMac: true, machineId: "mac", hub: "http://devbox.example.ts.net:4790" };
  it("runs the node's leave and says the hub removed it", async () => {
    const { p, ran, dir } = ports({ node, output: "mac left http://devbox.example.ts.net:4790.\nleft: removed\n" });
    expect(await new MacSetup(p, () => undefined).leave()).toEqual({ ok: true, told: "removed", hubName: "devbox", machineId: "mac" });
    expect(ran.at(-1)).toEqual({ file: path.join(dir, "bin", "fleetd"), args: ["node", "leave", "--home", path.join(dir, "node")] });
  });
});

/** A difference of versions between this app, this Mac's fleetd and the hub never stops setup: it resolves itself or
 * shows one plain fix. The hub ran 0.0.0-edge.202611071720+6d5a250 while the edge release already held a newer build. */
describe("a version difference", () => {
  const OLD = "0.0.0-edge.202611071720+6d5a250";
  const edgePending = { found: { hubUrl: ANSWER.hubUrl, hubName: "devbox", machineId: "mac", existing: false, here: { kind: "none" as const } }, token: "fle_token", version: OLD, expiresAt: ANSWER.expiresAt };
  const words = (value: unknown) => JSON.stringify(value).toLowerCase();

  it("an older app and a newer hub: an answer this app can't read says to update the app, with its button", async () => {
    const { p } = ports({ hubs: { [ANSWER.hubUrl]: () => json(200, { setup: 2, hub: { url: ANSWER.hubUrl } }) } });
    const { outcome } = await redeemMac(p, { code: "123456" });
    expect(outcome).toEqual({ ok: false, failure: APP_BEHIND });
    expect(APP_BEHIND.updateApp).toBe(true);
    expect(APP_BEHIND.message).toBe("This app is older than your workspace, so it can't set up this Mac.");
    expect(words(outcome)).not.toContain("mismatch");
  });

  it("a newer app and an older hub: an answer with fields this app doesn't know is read, and the hub's own build installed", async () => {
    const { p, fetched } = ports({ hubs: { [ANSWER.hubUrl]: () => json(200, { ...ANSWER, version: "0.8.0", someday: true }) } });
    const { outcome, pending } = await redeemMac(p, { code: "123456" });
    expect(outcome.ok).toBe(true);
    if (pending === undefined) throw new Error("no pending join");
    expect((await joinMac(p, pending, () => undefined)).state).toBe("done");
    expect(fetched).toEqual(["https://github.com/unlaboredlabs/fleetd/releases/download/v0.8.0/SHA256SUMS", "https://github.com/unlaboredlabs/fleetd/releases/download/v0.8.0/fleetd-bun-darwin-arm64"]);
  });

  it("a hub on an older link protocol: refused before the code is spent, in words, and the same code tries again", async () => {
    const output = "fleetd: the workspace runs an older fleetd than this machine. Fix: update the workspace (Updates in the app on your main machine, or fleetd update on the workspace), then run fleetd init again\n";
    const { p } = ports({ exit: 1, output });
    const end = await joinMac(p, edgePending, () => undefined);
    expect(end).toMatchObject({ state: "failed", retry: true, failure: { message: "Your workspace runs an older fleetd than this Mac, so this Mac can't join it yet." } });
    expect(end.failure?.fix).toContain("Settings › Workspace › Machines › Updates");
    expect(words(end.failure)).not.toMatch(/mismatch|protocol/u);
  });

  it("updates the hub with the key of the hub this app is signed in to at that address, and tells an admin from a member", async () => {
    const calls: string[] = [];
    const hub = (output: unknown) => ({
      url: "http://devbox.example.ts.net:4790/",
      call: (tool: "hub_info" | "hub_update"): Promise<CallOutcome> => {
        calls.push(tool);
        return Promise.resolve(tool === "hub_info" ? { ok: true, output } : { ok: true, output: { run: {} } });
      },
    });
    const admin = signedInPorts(() => [hub({ admin: true, me: { role: "admin" } })]);
    expect(await admin.hubRole(ANSWER.hubUrl)).toBe("admin");
    expect(await admin.updateHub(ANSWER.hubUrl)).toEqual({ ok: true });
    expect(calls).toEqual(["hub_info", "hub_info", "hub_update"]);
    expect(await signedInPorts(() => [hub({ admin: true, me: { role: "member" } })]).hubRole(ANSWER.hubUrl)).toBe("member");
    // Signed in to another hub, or none: where to press Update instead.
    const elsewhere = signedInPorts(() => [{ ...hub({}), url: "http://other:4790" }]);
    expect(await elsewhere.hubRole(ANSWER.hubUrl)).toBe("unknown");
    const refused = await elsewhere.updateHub(ANSWER.hubUrl);
    expect(refused.ok ? "" : refused.failure.fix).toContain("Settings › Workspace › Machines › Updates");

    // fleetd cloud, whose hub_info leaves hub_update out: never asked, and it says why.
    calls.length = 0;
    const cloud = await signedInPorts(() => [hub({ admin: true, me: { role: "owner" }, leftOut: ["hub_update", "hub_restart"] })]).updateHub(ANSWER.hubUrl);
    expect(cloud).toEqual({ ok: false, failure: { message: "fleetd cloud updates itself." } });
    expect(calls).toEqual(["hub_info"]);
  });
});
