// Tests for "Let bots use this computer" main process manager and menu bar / tray controller:
//  - Ed25519 keypair generation matches 32-byte raw SPKI/PKCS8 encoding verified by node:crypto
//  - switch on/off online and offline (immediate local off + key wipe + queued personal_computer_disable on reconnect)
//  - Stop online and offline (immediate indicator clear + child IPC stop_work)
//  - child revocation (hub 4002/4001) flips switch off and wipes local key
//  - child process ends when the app quits (tested against a real OS IPC child process)
//  - child crash clears the active sign and tray immediately (no stale sign left behind)
//  - isolated state coexistence beside <fleetdDir>/hub and <fleetdDir>/node
//  - workspace removal immediately stops its child and wipes its sealed key
import { fork } from "node:child_process";
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { PersonalComputerClient, type PcWebSocketCtor } from "../../../../fleetd/src/personal_computer/child.ts";
import {
  PC_LINK_PATH,
  personalLinkUrl,
  readPcUpgradeProof,
  verifyPcUpgradeProof,
  type PcClientFrame,
  type PcHubFrame,
} from "../../../../fleetd/src/shared/personal_computer_link.ts";
import type { CallOutcome } from "../shared/hub";
import {
  generatePersonalComputerKeyPair,
  PersonalComputerManager,
  resolvePackagedMacScreenHelperPath,
  spawnUtilityPersonalComputerChild,
  workspaceDataDir,
  type KeySeal,
  type PcChildConfig,
  type PcChildToApp,
  type PersonalComputerChild,
  type PersonalComputerPorts,
  type PersonalComputerWorkspace,
  type UtilityProcessLike,
} from "./personalComputer";
import { PersonalComputerTray, type TrayLike } from "./personalComputerTray";

const dirs: string[] = [];
const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleetd-pc-test-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of dirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

class FakeChild implements PersonalComputerChild {
  pid = 4242;
  stoppedRunIds: string[] = [];
  shutdownCalls: Array<{ readonly revoke?: boolean; readonly immediate?: boolean }> = [];
  readonly #messageListeners = new Set<(message: PcChildToApp) => void>();
  readonly #exitListeners = new Set<(code: number) => void>();
  exited = false;

  /** What the helper says of its link and its runs, each `<bot>: <command>` under its id. */
  state(connected: boolean, runs: Record<string, string> = {}): void {
    this.emit({
      t: "state",
      connected,
      runs: Object.entries(runs).map(([runId, text]) => {
        const [botTitle = "", summary = ""] = text.split(": ");
        return { runId, botTitle, summary, startedAt: "2026-12-24T14:00:01.000Z" };
      }),
    });
  }

  emit(message: PcChildToApp): void {
    for (const l of this.#messageListeners) l(message);
  }

  crash(code = 139): void {
    if (this.exited) return;
    this.exited = true;
    for (const l of this.#exitListeners) l(code);
  }

  stopWork(runId: string): void {
    this.stoppedRunIds.push(runId);
  }

  shutdown(opts?: { readonly revoke?: boolean; readonly immediate?: boolean }): void {
    this.shutdownCalls.push(opts ?? {});
    if (!this.exited) {
      this.exited = true;
      for (const l of this.#exitListeners) l(0);
    }
  }

  onMessage(listener: (message: PcChildToApp) => void): () => void {
    this.#messageListeners.add(listener);
    return () => this.#messageListeners.delete(listener);
  }

  onExit(listener: (code: number) => void): () => void {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }
}

const fakeSeal: KeySeal = {
  encrypt: (plain) => Buffer.from(`sealed:${plain}`, "utf8"),
  decrypt: (blob) => {
    const text = blob.toString("utf8");
    // Like Electron's safeStorage: nothing in, nothing out, and no error.
    if (text === "") return "";
    if (!text.startsWith("sealed:")) throw new Error("bad seal");
    return text.slice("sealed:".length);
  },
};

const enabledAs = (computerId: string): CallOutcome => ({ ok: true, output: { computer: { computerId } } });

type Call = { readonly tool: string; readonly input: unknown };

/** One workspace as the app holds it. `url` and `live` change under the manager as they do in the app. */
class FakeWorkspace implements PersonalComputerWorkspace {
  readonly calls: Call[] = [];
  live = true;
  /** The person this app is paired as. */
  key = "key-of-first";
  #enabled = 0;

  constructor(
    public address: string,
    private readonly answer?: (call: Call) => Promise<CallOutcome> | undefined,
  ) {}

  url(): string {
    return this.address;
  }

  keyed(): { readonly key: string } {
    return { key: this.key };
  }

  state(): { readonly phase: string } {
    return { phase: this.live ? "live" : "offline" };
  }

  call(request: Call): Promise<CallOutcome> {
    this.calls.push({ tool: request.tool, input: request.input });
    if (!this.live) return Promise.resolve({ ok: false, error: { code: "offline", message: "Offline" } });
    const answered = this.answer?.(request);
    if (answered !== undefined) return answered;
    return Promise.resolve(request.tool === "personal_computer_enable" ? enabledAs(`pc_${String(++this.#enabled)}`) : { ok: true, output: { ok: true } });
  }

  /** The computer ids turned off here, in order. */
  disabled(): unknown[] {
    return this.calls.filter((c) => c.tool === "personal_computer_disable").map((c) => (c.input as { computerId: string }).computerId);
  }
}

function setup(opts: { root?: string; platform?: NodeJS.Platform; address?: string; answer?: (call: Call) => Promise<CallOutcome> | undefined; ports?: Partial<PersonalComputerPorts> } = {}) {
  const root = opts.root ?? makeTempDir();
  const dir = path.join(root, "personal-computer");
  const workspace = new FakeWorkspace(opts.address ?? "http://devbox.local:4790", opts.answer);
  const workspaces = new Map<string, FakeWorkspace>([["h1", workspace]]);
  const spawned: Array<{ config: PcChildConfig; child: FakeChild }> = [];
  let clock = Date.parse("2026-12-24T14:00:00.000Z");
  const manager = new PersonalComputerManager({
    dir,
    platform: opts.platform ?? "darwin",
    computerName: () => "devbox",
    now: () => (clock += 1000),
    seal: fakeSeal,
    workspace: (hub) => workspaces.get(hub),
    spawnChild: (config) => {
      const child = new FakeChild();
      spawned.push({ config, child });
      return child;
    },
    ...opts.ports,
  });
  return { root, dir, manager, workspace, workspaces, spawned, child: (i = 0) => must(spawned[i]).child };
}

/** A workspace's end of /personal/link, over a real socket. */
async function linkServer(check?: (headers: Headers, host: string) => void) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: PC_LINK_PATH });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const host = `127.0.0.1:${String((wss.address() as AddressInfo).port)}`;
  const results: Array<Extract<PcClientFrame, { t: "pc_run_result" }>> = [];
  let socket: WebSocket | undefined;
  wss.on("connection", (ws, req) => {
    socket = ws;
    check?.(new Headers(Object.entries(req.headers).flatMap(([k, v]): Array<[string, string]> => (typeof v === "string" ? [[k, v]] : []))), host);
    ws.send(JSON.stringify({ t: "challenge", nonce: "nonce" } satisfies PcHubFrame));
    ws.on("message", (raw) => {
      const frame = JSON.parse(Buffer.from(raw as Buffer).toString("utf8")) as PcClientFrame;
      if (frame.t === "hello") {
        ws.send(JSON.stringify({ t: "welcome", computerId: frame.computerId, name: frame.name, hubId: "h1", protocol: 1 } satisfies PcHubFrame));
      } else if (frame.t === "pc_run_result") {
        results.push(frame);
      }
    });
  });
  return {
    host,
    results,
    run: (runId: string, command: string, botTitle = "Fleetd") =>
      must(socket).send(JSON.stringify({ t: "pc_run", id: `req_${runId}`, runId, botTitle, command, timeoutSec: 90 } satisfies PcHubFrame)),
    close: () => new Promise<void>((resolve) => wss.close(() => resolve())),
  };
}

/** The real helper's client, in this process. */
const realClient = (homeDir: string) => (config: PcChildConfig): PersonalComputerChild => {
  const messages = new Set<(m: PcChildToApp) => void>();
  const exits = new Set<(code: number) => void>();
  const emit = (m: PcChildToApp) => messages.forEach((l) => l(m));
  const client = new PersonalComputerClient(config, {
    WebSocket: WebSocket as unknown as PcWebSocketCtor,
    homeDir,
    onState: (state) => emit({ t: "state", ...state }),
    onRevoked: (reason) => emit({ t: "revoked", reason }),
  });
  queueMicrotask(() => client.start());
  return {
    stopWork: (runId) => void client.stopWork(runId),
    shutdown: (opts) => void client.shutdown(opts?.revoke === true).then(() => exits.forEach((l) => l(0))),
    onMessage: (listener) => {
      messages.add(listener);
      return () => messages.delete(listener);
    },
    onExit: (listener) => {
      exits.add(listener);
      return () => exits.delete(listener);
    },
  };
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    if (process.platform !== "linux") return true;
    const stat = fs.readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    return stat[stat.lastIndexOf(")") + 2] !== "Z";
  } catch {
    return false;
  }
};

/** The pid a command wrote to `file`, once it has. */
const pidIn = (file: string): Promise<number> =>
  vi.waitFor(
    () => {
      const pid = Number.parseInt(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "", 10);
      expect(pid).toBeGreaterThan(1);
      return pid;
    },
    { timeout: 5_000 },
  );

function makeFakeTray() {
  const created: Array<{
    title: string;
    tooltip: string;
    menu: unknown;
    destroyed: boolean;
  }> = [];
  const menus: Array<Array<{ label?: string; click?: () => void }>> = [];
  const stopped: string[] = [];
  let openedSettings = 0;

  const tray = new PersonalComputerTray({
    platform: "darwin",
    createTray: (): TrayLike => {
      const rec = { title: "", tooltip: "", menu: null as unknown, destroyed: false };
      created.push(rec);
      return {
        setTitle: (t) => (rec.title = t),
        setToolTip: (t) => (rec.tooltip = t),
        setContextMenu: (m) => (rec.menu = m),
        destroy: () => (rec.destroyed = true),
      };
    },
    buildMenu: (template) => {
      menus.push(template as Array<{ label?: string; click?: () => void }>);
      return template as never;
    },
    stop: (hub, runId) => stopped.push(`${hub} ${runId}`),
    openSettings: () => {
      openedSettings += 1;
    },
  });
  return { tray, created, menus, stopped, getOpenedSettings: () => openedSettings };
}

function must<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error("expected defined value");
  return value;
}

describe("PersonalComputerManager", () => {
  it("generates a valid 32-byte raw Ed25519 keypair compatible with upgrade proof verification", () => {
    const { pubKey, privateKeyB64 } = generatePersonalComputerKeyPair();
    const pubRaw = Buffer.from(pubKey, "base64");
    const privRaw = Buffer.from(privateKeyB64, "base64");
    expect(pubRaw.length).toBe(32);
    expect(privRaw.length).toBe(32);

    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pubRaw]);
    const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), privRaw]);
    const message = Buffer.from("fleetd personal computer link upgrade v1\ndevbox:4790\n/personal/link\npc_1\n1700000000000");
    const sig = sign(null, message, createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" }));
    expect(verify(null, message, createPublicKey({ key: spki, format: "der", type: "spki" }), sig)).toBe(true);
  });

  it("starts off by default, enables online with Ed25519 pubKey, tracks runs and drives the tray", async () => {
    const { manager, spawned, workspace } = setup();
    const { tray, created, menus } = makeFakeTray();
    manager.onActiveChange((active) => tray.update(active));

    expect(manager.snapshot("h1").status).toEqual({ kind: "off" });
    expect(tray.state().visible).toBe(false);
    expect(created).toHaveLength(0);

    const enabled = await manager.enable("h1");
    expect(enabled.ok).toBe(true);
    expect(workspace.calls[0]?.tool).toBe("personal_computer_enable");
    const enableInput = workspace.calls[0]?.input as { name: string; platform: string; pubKey: string };
    expect(enableInput.name).toBe("devbox");
    expect(enableInput.platform).toBe("macos");
    expect(Buffer.from(enableInput.pubKey, "base64").length).toBe(32);

    expect(spawned).toHaveLength(1);
    const firstSpawn = must(spawned[0]);
    expect(firstSpawn.config.computerId).toBe("pc_1");
    expect(firstSpawn.config.pubKey).toBe(enableInput.pubKey);
    expect(Buffer.from(firstSpawn.config.privateKeyB64, "base64").length).toBe(32);
    expect(firstSpawn.config.parentPid).toBe(process.pid);

    const child = firstSpawn.child;
    child.emit({ t: "ready" });
    child.state(true);
    expect(manager.snapshot("h1").status).toEqual({ kind: "idle" });
    expect(tray.state().visible).toBe(false);

    child.state(true, { r1: "Fleetd: git status -sb" });
    expect(manager.snapshot("h1").status).toMatchObject({
      kind: "in_use",
      runs: [{ runId: "r1", bot: "Fleetd", command: "git status -sb" }],
    });
    expect(tray.state().visible).toBe(true);
    expect(tray.state().title).toBe(" Fleetd");
    expect(tray.state().labels).toContain("Stop");
    expect(created).toHaveLength(1);
    expect(menus.at(-1)?.some((m) => m.label === "Fleetd is using this computer")).toBe(true);

    child.state(true);
    expect(manager.snapshot("h1").status).toEqual({ kind: "idle" });
    // Tray disappears immediately when nothing runs.
    expect(tray.state().visible).toBe(false);
    expect(must(created[0]).destroyed).toBe(true);
  });

  it("turns off at once even when offline, wipes the sealed key, and calls personal_computer_disable on reconnect", async () => {
    const { dir, manager, spawned, workspace } = setup();
    const { tray } = makeFakeTray();
    manager.onActiveChange((active) => tray.update(active));

    await manager.enable("h1");
    const child = must(spawned[0]).child;
    child.state(true);
    child.state(true, { r_off: "Fleetd: sleep 60" });
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(true);

    // Drop offline while a command is running.
    workspace.live = false;
    child.state(false, { r_off: "Fleetd: sleep 60" });
    expect(manager.snapshot("h1").status).toMatchObject({ kind: "offline", runs: [{ runId: "r_off" }] });

    // Turning off offline succeeds immediately, shuts down child with revoke, removes key, and clears tray.
    const disabled = await manager.disable("h1");
    expect(disabled.ok).toBe(true);
    expect(disabled.snapshot.status).toEqual({ kind: "off" });
    expect(child.shutdownCalls).toEqual([{ revoke: true }]);
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(false);
    expect(tray.state().visible).toBe(false);
    expect(workspace.disabled()).toEqual([]);

    // Reconnect flushes the queued disable automatically.
    workspace.live = true;
    await manager.onHubLive("h1");
    expect(workspace.disabled()).toEqual(["pc_1"]);
  });

  it("stops a running command at once when offline without waiting on the workspace", async () => {
    const { manager, spawned, workspace } = setup();
    const { tray } = makeFakeTray();
    manager.onActiveChange((active) => tray.update(active));

    await manager.enable("h1");
    const child = must(spawned[0]).child;
    child.state(true);
    child.state(true, { r_stop: "Personal: find ~ -name '*.pdf'" });
    expect(tray.state().visible).toBe(true);

    workspace.live = false;
    child.state(false, { r_stop: "Personal: find ~ -name '*.pdf'" });

    const stopped = await manager.stop("h1", "r_stop");
    expect(stopped.ok).toBe(true);
    expect(child.stoppedRunIds).toEqual(["r_stop"]);
    expect(workspace.calls.filter((c) => c.tool === "personal_computer_stop")).toHaveLength(0);
    expect(tray.state().visible).toBe(false);
    expect(stopped.snapshot.status).toEqual({ kind: "offline", runs: [] });
    expect(stopped.snapshot.notice).toMatchObject({ kind: "stopped", bot: "Personal" });
  });

  it("turns off and wipes the key if the workspace revokes the link", async () => {
    const { dir, manager, spawned } = setup();
    await manager.enable("h1");
    const child = must(spawned[0]).child;
    child.state(true);
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(true);

    child.emit({ t: "revoked", reason: "personal computer switch turned off" });
    expect(manager.snapshot("h1").status).toEqual({ kind: "off" });
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(false);
  });

  it("leaves no sign behind when the child crashes mid-run", async () => {
    const { manager, spawned } = setup();
    const { tray, created } = makeFakeTray();
    manager.onActiveChange((active) => tray.update(active));

    await manager.enable("h1");
    const child = must(spawned[0]).child;
    child.state(true);
    child.state(true, { r_crash: "Fleetd: npm run build" });
    expect(tray.state().visible).toBe(true);
    expect(manager.active().runs).toHaveLength(1);

    // Simulate sudden child crash.
    child.crash(139);

    expect(manager.active().runs).toHaveLength(0);
    expect(tray.state().visible).toBe(false);
    expect(must(created[0]).destroyed).toBe(true);
    expect(manager.snapshot("h1").status).toMatchObject({ kind: "error", on: true });
  });

  it("refuses to turn on while offline and surfaces a quiet plain line with switch still off", async () => {
    const { manager, spawned, workspace } = setup();
    workspace.live = false;
    const res = await manager.enable("h1");
    expect(res.ok).toBe(false);
    expect(res.snapshot.status).toMatchObject({
      kind: "error",
      on: false,
      quiet: true,
      message: "You're offline. Connect to your workspace to turn this on.",
    });
    expect(spawned).toHaveLength(0);
  });

  it("delivers config strictly over IPC to a real child process and ends it on dispose()", async () => {
    const root = makeTempDir();
    const script = path.join(root, "fake-utility-child.mjs");
    fs.writeFileSync(
      script,
      [
        `process.on("message", (msg) => {`,
        `  if (msg && msg.t === "start") {`,
        `    const envHasKey = Object.values(process.env).includes(msg.config.privateKeyB64);`,
        `    const argvHasKey = process.argv.includes(msg.config.privateKeyB64);`,
        `    if (envHasKey || argvHasKey) process.exit(42);`,
        `    process.send?.({ t: "ready" });`,
        `    process.send?.({ t: "state", connected: true, runs: [] });`,
        `  }`,
        `  if (msg && msg.t === "shutdown") {`,
        `    process.exit(0);`,
        `  }`,
        `});`,
      ].join("\n"),
    );

    const { pubKey, privateKeyB64 } = generatePersonalComputerKeyPair();
    const child = spawnUtilityPersonalComputerChild(
      (): UtilityProcessLike => {
        const proc = fork(script, [], { stdio: "ignore" });
        return {
          pid: proc.pid,
          postMessage: (m) => proc.send(m as never),
          kill: () => proc.kill("SIGTERM"),
          on: ((event: "message" | "exit", listener: (arg: unknown) => void) => {
            if (event === "message") proc.on("message", listener);
            else proc.on("exit", (code) => listener(code ?? 1));
          }) as UtilityProcessLike["on"],
        };
      },
      {
        hubUrl: "http://127.0.0.1:4790",
        computerId: "pc_real123456",
        name: "devbox",
        platform: "linux",
        dataDir: path.join(root, "ws-h1"),
        privateKeyB64,
        pubKey,
        parentPid: process.pid,
      },
    );

    expect(child.pid).toBeTypeOf("number");
    const pid = must(child.pid);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for connected state")), 4000);
      child.onMessage((msg) => {
        if (msg.t === "state" && msg.connected) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    const exited = new Promise<number>((resolve) => {
      child.onExit((code) => resolve(code));
    });
    child.shutdown({ revoke: false, immediate: true });
    await exited;

    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  it("stores switch state and sealed keys under <fleetdDir>/personal-computer without touching hub or node folders", async () => {
    const root = makeTempDir();
    const hubSqlite = path.join(root, "hub", "hub.sqlite");
    const nodeJson = path.join(root, "node", "node.json");
    fs.mkdirSync(path.dirname(hubSqlite), { recursive: true });
    fs.mkdirSync(path.dirname(nodeJson), { recursive: true });
    fs.writeFileSync(hubSqlite, "hub-data");
    fs.writeFileSync(nodeJson, '{"machineId":"m1"}');

    const { dir, manager } = setup({ root, platform: "linux" });
    await manager.enable("h1");
    const wsDir = workspaceDataDir(dir, "h1");
    expect(fs.existsSync(path.join(dir, "state.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(true);
    expect(fs.existsSync(path.join(wsDir, "activity.jsonl"))).toBe(false);
    expect(fs.readFileSync(hubSqlite, "utf8")).toBe("hub-data");
    expect(fs.readFileSync(nodeJson, "utf8")).toBe('{"machineId":"m1"}');
  });

  it("disables and shuts down a workspace's child when that workspace is removed from the app", async () => {
    const { dir, manager, spawned, workspaces, workspace } = setup();
    await manager.enable("h1");
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(true);

    workspaces.delete("h1");
    manager.onHubsChanged();
    expect(workspace.disabled()).toEqual(["pc_1"]);
    expect(manager.snapshot("h1").status).toEqual({ kind: "off" });
    expect(must(spawned[0]).child.shutdownCalls).toEqual([{ revoke: true }]);
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(false);
  });

  it("triggers Stop from the tray menu and keeps Linux tray title empty", () => {
    const stopped: Array<string> = [];
    const created: Array<{ title: string; tooltip: string; destroyed: boolean }> = [];
    let lastTemplate: Array<{ label?: string; click?: () => void }> = [];
    const linuxTray = new PersonalComputerTray({
      platform: "linux",
      createTray: (): TrayLike => {
        const rec = { title: "", tooltip: "", destroyed: false };
        created.push(rec);
        return {
          setTitle: (t) => (rec.title = t),
          setToolTip: (t) => (rec.tooltip = t),
          setContextMenu: () => undefined,
          destroy: () => (rec.destroyed = true),
        };
      },
      buildMenu: (template) => {
        lastTemplate = template as Array<{ label?: string; click?: () => void }>;
        return template as never;
      },
      stop: (hub, runId) => stopped.push(`${hub} ${runId}`),
      openSettings: vi.fn(),
    });

    linuxTray.update({
      runs: [{ runId: "r_lin", hub: "h1", bot: "Fleetd", command: "ls -la ~/Projects", startedAt: "2026-12-24T14:00:00.000Z" }],
    });
    expect(linuxTray.state().visible).toBe(true);
    expect(must(created[0]).title).toBe("");
    expect(must(created[0]).tooltip).toContain("Fleetd is using this computer");
    const stopItem = lastTemplate.find((i) => i.label === "Stop");
    expect(stopItem).toBeDefined();
    stopItem?.click?.();
    expect(stopped).toEqual(["h1 r_lin"]);

    linuxTray.update({ runs: [] });
    expect(linuxTray.state().visible).toBe(false);
    expect(must(created[0]).destroyed).toBe(true);
  });

  it("connects the real PersonalComputerClient over /personal/link, executes a command, and stops it cleanly", async () => {
    let expectedPubKey = "";
    let proofVerified = false;
    const server = await linkServer((headers, host) => {
      const proof = readPcUpgradeProof(headers);
      proofVerified = proof !== undefined && verifyPcUpgradeProof(proof, { host, path: PC_LINK_PATH, now: Date.now(), pubKey: expectedPubKey }).ok;
    });
    const root = makeTempDir();
    const { manager } = setup({
      root,
      platform: "linux",
      address: `http://${server.host}`,
      answer: ({ tool, input }) => {
        if (tool === "personal_computer_enable") expectedPubKey = (input as { pubKey: string }).pubKey;
        return undefined;
      },
      ports: { spawnChild: realClient(root) },
    });
    try {
      expect((await manager.enable("h1")).ok).toBe(true);
      await vi.waitFor(() => expect(manager.snapshot("h1").status).toEqual({ kind: "idle" }), { timeout: 5_000 });
      expect(proofVerified).toBe(true);

      server.run("run_live_1", "sleep 30");
      await vi.waitFor(
        () => expect(manager.snapshot("h1").status).toMatchObject({ kind: "in_use", runs: [{ runId: "run_live_1", bot: "Fleetd", command: "sleep 30" }] }),
        { timeout: 5_000 },
      );
      await manager.stop("h1", "run_live_1");
      expect(manager.snapshot("h1").status).toEqual({ kind: "idle" });
      await vi.waitFor(() => expect(server.results).toMatchObject([{ runId: "run_live_1", stoppedByPerson: true }]), { timeout: 5_000 });
    } finally {
      await manager.dispose();
      await server.close();
    }
  });

  it("kills detached nohup descendants on Stop and on app quit (dispose)", async () => {
    const root = makeTempDir();
    const server = await linkServer();
    const { manager } = setup({ root, platform: "linux", address: `http://${server.host}`, ports: { spawnChild: realClient(root) } });
    const detached = (file: string) => `nohup sleep 60 </dev/null >/dev/null 2>&1 & echo $! > ${JSON.stringify(file)}; sleep 30`;
    const pids: number[] = [];
    try {
      await manager.enable("h1");
      await vi.waitFor(() => expect(manager.snapshot("h1").status).toEqual({ kind: "idle" }), { timeout: 5_000 });
      expect(manager.hasLiveChildren()).toBe(true);

      const stopFile = path.join(root, "stop.pid");
      server.run("run_nohup_stop", detached(stopFile));
      const stopPid = await pidIn(stopFile);
      pids.push(stopPid);
      expect(isAlive(stopPid)).toBe(true);
      await manager.stop("h1", "run_nohup_stop");
      await vi.waitFor(
        () => {
          expect(isAlive(stopPid)).toBe(false);
          expect(server.results.some((r) => r.runId === "run_nohup_stop")).toBe(true);
        },
        { timeout: 5_000 },
      );

      const quitFile = path.join(root, "quit.pid");
      server.run("run_nohup_quit", detached(quitFile));
      const quitPid = await pidIn(quitFile);
      pids.push(quitPid);
      expect(isAlive(quitPid)).toBe(true);
      await manager.dispose();
      expect(manager.hasLiveChildren()).toBe(false);
      await vi.waitFor(() => expect(isAlive(quitPid)).toBe(false), { timeout: 5_000 });
    } finally {
      await manager.dispose();
      for (const pid of pids) if (isAlive(pid)) process.kill(pid, "SIGKILL");
      await server.close();
    }
  });

  it("starts the child only from this computer's local switch, never from workspace reconnects or missing local keys", async () => {
    const root = makeTempDir();
    const { dir, manager, spawned } = setup({ root });

    // Local switch is off: startup and hub-live notifications never spawn a child.
    await manager.start();
    await manager.onHubLive("h1");
    expect(spawned).toHaveLength(0);
    expect(manager.snapshot("h1").status).toEqual({ kind: "off" });

    // Even if local state.json says enabled, without a sealed local key on this computer the child never starts and the switch flips off.
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(dir, "state.json"),
      JSON.stringify({
        version: 1,
        workspaces: {
          h1: { origin: "http://devbox.local:4790", computerId: "pc_orphan1234", pubKey: "AAAA" },
        },
      }),
      { mode: 0o600 },
    );
    const { manager: reloaded, spawned: reloadedSpawned, workspace } = setup({ root });
    await reloaded.start();
    await reloaded.onHubLive("h1");
    expect(reloadedSpawned).toHaveLength(0);
    expect(reloaded.snapshot("h1").status).toEqual({ kind: "off" });
    expect(new Set(workspace.disabled())).toEqual(new Set(["pc_orphan1234"]));
  });

  it("drops the sealed key and queues revocation even when switching off on a half-dead connection, and rotates keys on re-enable", async () => {
    let failDisable = true;
    const { dir, manager, child, workspace } = setup({
      answer: ({ tool }) => (tool === "personal_computer_disable" && failDisable ? Promise.reject(new Error("half-dead socket timeout")) : undefined),
    });

    await manager.enable("h1");
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(true);

    // Hub still claims live=true, yet disable fails as on a half-dead connection.
    const off = await manager.disable("h1");
    expect(off.ok).toBe(true);
    expect(off.snapshot.status).toEqual({ kind: "off" });
    expect(child().shutdownCalls).toEqual([{ revoke: true }]);
    // Key is wiped immediately on disk and pending revoke is persisted.
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "key-h1.json"))).toBe(false);
    const pendingRaw = fs.readFileSync(path.join(dir, "pending-revokes.json"), "utf8");
    expect(pendingRaw).toContain("pc_1");

    // Once connection recovers, pending revoke flushes automatically.
    failDisable = false;
    await manager.onHubLive("h1");
    expect(workspace.disabled()).toEqual(["pc_1", "pc_1"]);
    expect(fs.readFileSync(path.join(dir, "pending-revokes.json"), "utf8")).not.toContain("pc_1");

    // Turning back on generates a brand-new Ed25519 keypair and calls personal_computer_enable fresh.
    await manager.enable("h1");
    const enablePubKeys = workspace.calls.filter((c) => c.tool === "personal_computer_enable").map((c) => (c.input as { pubKey: string }).pubKey);
    expect(enablePubKeys).toHaveLength(2);
    expect(enablePubKeys[1]).not.toBe(enablePubKeys[0]);
  });

  it("shows every bot at work, and Stop ends the one command it was clicked for", async () => {
    const root = makeTempDir();
    const server = await linkServer();
    const { manager, workspace } = setup({ root, platform: "linux", address: `http://${server.host}`, ports: { spawnChild: realClient(root) } });
    try {
      await manager.enable("h1");
      await vi.waitFor(() => expect(manager.snapshot("h1").status).toEqual({ kind: "idle" }), { timeout: 5_000 });
      const [alpha, beta] = [path.join(root, "alpha.pid"), path.join(root, "beta.pid")];
      server.run("run_a", `echo $$ > ${JSON.stringify(alpha)}; sleep 61`, "Alpha");
      server.run("run_b", `echo $$ > ${JSON.stringify(beta)}; sleep 62`, "Beta");
      const [alphaPid, betaPid] = [await pidIn(alpha), await pidIn(beta)];
      expect(manager.active().runs.map((run) => run.bot)).toEqual(["Alpha", "Beta"]);

      await manager.stop("h1", "run_a");
      expect(manager.active().runs.map((run) => run.bot)).toEqual(["Beta"]);
      await vi.waitFor(() => expect(server.results).toMatchObject([{ runId: "run_a", stoppedByPerson: true }]), { timeout: 5_000 });
      expect(isAlive(alphaPid)).toBe(false);
      expect(isAlive(betaPid)).toBe(true);
      expect(workspace.calls.at(-1)).toEqual({ tool: "personal_computer_stop", input: { computerId: "pc_1", runId: "run_a" } });

      await manager.stop("h1", "run_b");
      await vi.waitFor(() => expect(isAlive(betaPid)).toBe(false), { timeout: 5_000 });
      expect(manager.snapshot("h1").status).toEqual({ kind: "idle" });
    } finally {
      await manager.dispose();
      await server.close();
    }
  });

  it("SIGKILLs a frozen helper ignoring IPC and SIGTERM and sweeps its tagged commands on Stop, Off, and dispose()", async () => {
    const root = makeTempDir();
    const frozenScript = path.join(root, "frozen-helper.mjs");
    fs.writeFileSync(
      frozenScript,
      [
        `import { spawn } from "node:child_process";`,
        `import fs from "node:fs";`,
        `import path from "node:path";`,
        `process.on("SIGTERM", () => {});`,
        `process.on("message", (msg) => {`,
        `  if (msg && msg.t === "start") {`,
        `    const sleep = spawn("sleep", ["60"], {`,
        `      detached: true,`,
        `      stdio: "ignore",`,
        `      env: { ...process.env, FLEETD_PC_CLIENT_ID: msg.config.clientId },`,
        `    });`,
        `    sleep.unref();`,
        `    fs.writeFileSync(path.join(msg.config.dataDir, "cmd.pid"), String(sleep.pid));`,
        `    process.send?.({ t: "ready" });`,
        `    process.send?.({`,
        `      t: "state",`,
        `      connected: true,`,
        `      runs: [{ runId: "r_frozen", botTitle: "Fleetd", summary: "sleep 60", startedAt: "2026-12-24T14:00:00.000Z" }],`,
        `    });`,
        `  }`,
        `  // Intentionally ignore stop_work and shutdown as a wedged helper would.`,
        `});`,
      ].join("\n"),
    );

    const pidsToClean: number[] = [];
    const makeManager = (dir: string) => {
      const spawnedPids: number[] = [];
      const { manager } = setup({
        root: dir,
        platform: "linux",
        ports: {
        stopGraceMs: 120,
        shutdownGraceMs: 120,
        spawnChild: (config) => {
          const child = spawnUtilityPersonalComputerChild(
            (): UtilityProcessLike => {
              const proc = fork(frozenScript, [], { stdio: "ignore" });
              if (proc.pid !== undefined) {
                spawnedPids.push(proc.pid);
                pidsToClean.push(proc.pid);
              }
              return {
                pid: proc.pid,
                postMessage: (m) => proc.send(m as never),
                // Electron utilityProcess.kill() sends only SIGTERM.
                kill: () => proc.kill("SIGTERM"),
                on: ((event: "message" | "exit", listener: (arg: unknown) => void) => {
                  if (event === "message") proc.on("message", listener);
                  else proc.on("exit", (code) => listener(code ?? 1));
                }) as UtilityProcessLike["on"],
              };
            },
            config,
            { shutdownGraceMs: 120 },
          );
          return child;
        },
        },
      });
      return { manager, spawnedPids };
    };

    const readCmdPid = async (dir: string): Promise<number> => {
      const pid = await pidIn(path.join(workspaceDataDir(path.join(dir, "personal-computer"), "h1"), "cmd.pid"));
      pidsToClean.push(pid);
      return pid;
    };

    try {
      // Case 1: Stop SIGKILLs the frozen helper and sweeps its tagged command dead.
      const dir1 = path.join(root, "case-stop");
      const { manager: m1, spawnedPids: p1 } = makeManager(dir1);
      await m1.enable("h1");
      const cmdPid1 = await readCmdPid(dir1);
      const helperPid1 = must(p1[0]);
      expect(isAlive(helperPid1)).toBe(true);
      expect(isAlive(cmdPid1)).toBe(true);

      await vi.waitFor(() => expect(m1.active().runs).toHaveLength(1), { timeout: 5_000 });
      await m1.stop("h1", "r_frozen");
      await vi.waitFor(
        () => {
          expect(isAlive(helperPid1)).toBe(false);
          expect(isAlive(cmdPid1)).toBe(false);
        },
        { timeout: 5_000 },
      );
      await m1.dispose();

      // Case 2: Turning the switch off SIGKILLs the frozen helper and sweeps its tagged command dead.
      const dir2 = path.join(root, "case-off");
      const { manager: m2, spawnedPids: p2 } = makeManager(dir2);
      await m2.enable("h1");
      const cmdPid2 = await readCmdPid(dir2);
      const helperPid2 = must(p2[0]);
      expect(isAlive(helperPid2)).toBe(true);
      expect(isAlive(cmdPid2)).toBe(true);

      await m2.disable("h1");
      await vi.waitFor(
        () => {
          expect(isAlive(helperPid2)).toBe(false);
          expect(isAlive(cmdPid2)).toBe(false);
        },
        { timeout: 5_000 },
      );
      await m2.dispose();

      // Case 3: App quit (dispose) SIGKILLs the frozen helper and sweeps its tagged command dead before resolving.
      const dir3 = path.join(root, "case-dispose");
      const { manager: m3, spawnedPids: p3 } = makeManager(dir3);
      await m3.enable("h1");
      const cmdPid3 = await readCmdPid(dir3);
      const helperPid3 = must(p3[0]);
      expect(isAlive(helperPid3)).toBe(true);
      expect(isAlive(cmdPid3)).toBe(true);

      await m3.dispose();
      expect(isAlive(helperPid3)).toBe(false);
      expect(isAlive(cmdPid3)).toBe(false);
    } finally {
      for (const pid of pidsToClean) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already dead.
        }
      }
    }
  });

  it("forgets the switch and deletes any prior sealed key when enable() fails", async () => {
    const { dir, manager, workspace } = setup();
    await manager.enable("h1");
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(true);

    workspace.live = false;
    expect((await manager.enable("h1")).ok).toBe(false);
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"))).toEqual({ version: 1, workspaces: {} });
  });
});

/** A turn-on the workspace answers only when the test says so. */
function slowEnable() {
  const answers: Array<(id: string) => void> = [];
  const answer = ({ tool }: Call) => (tool === "personal_computer_enable" ? new Promise<CallOutcome>((resolve) => answers.push((id) => resolve(enabledAs(id)))) : undefined);
  return { answer, reply: (i: number, id: string) => must(answers[i])(id) };
}

describe("the switch, in every order of events", () => {
  it("pairing the slot with another workspace ends the old registration, also across a restart", async () => {
    const { root, dir, manager, workspace, spawned, child } = setup();
    await manager.enable("h1");
    child().state(true, { r1: "Alpha: make" });

    workspace.address = "http://other.local:4790";
    manager.onHubsChanged();
    expect(child().shutdownCalls).toEqual([{ revoke: true }]);
    expect(manager.snapshot("h1").status).toEqual({ kind: "off" });
    expect(manager.active().runs).toEqual([]);
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(false);
    // The workspace now in the slot is never told about the other one's computer; that one is, wherever it is next.
    await manager.onHubLive("h1");
    expect(workspace.disabled()).toEqual([]);

    const next = setup({ root, address: "http://other.local:4790" });
    const back = new FakeWorkspace("http://devbox.local:4790");
    next.workspaces.set("h2", back);
    await next.manager.start();
    await next.manager.onHubLive("h1");
    await next.manager.onHubLive("h2");
    expect([...spawned.slice(1), ...next.spawned]).toEqual([]);
    expect(next.workspace.disabled()).toEqual([]);
    expect(back.disabled()).toEqual(["pc_1"]);
  });

  it("pairing the same workspace again as another person turns the first person's switch off", async () => {
    const forbidden = (call: Call) => (call.tool === "personal_computer_disable" && workspace.key !== "key-of-first" ? Promise.resolve<CallOutcome>({ ok: false, error: { code: "forbidden", message: "Not yours" } }) : undefined);
    const { root, dir, manager, workspace, spawned, child } = setup({ answer: (call) => forbidden(call) });
    await manager.enable("h1");
    child().state(true, { r1: "Alpha: make" });
    // Any other change to the list of workspaces leaves it on.
    manager.onHubsChanged();
    expect(manager.snapshot("h1").status.kind).toBe("in_use");

    workspace.key = "key-of-second";
    manager.onHubsChanged();
    // The helper ends with its commands, and takes the first person's registration back on its own link.
    expect(child().shutdownCalls).toEqual([{ revoke: true }]);
    expect(manager.active().runs).toEqual([]);
    expect(manager.snapshot("h1").status).toMatchObject({ kind: "error", on: false });
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(false);

    // The second person may not turn off the first one's computer: that waits, also across a restart, for the first.
    await manager.onHubLive("h1");
    const next = setup({ root });
    await next.manager.start();
    await next.manager.onHubLive("h1");
    expect([...spawned.slice(1), ...next.spawned]).toEqual([]);
    expect(next.workspace.disabled()).toEqual(["pc_1"]);
  });

  it("pairing again as another person while Turn on waits for its answer starts nothing", async () => {
    const slow = slowEnable();
    const { manager, workspace, spawned } = setup({ answer: slow.answer });
    const turningOn = manager.enable("h1");
    workspace.key = "key-of-second";
    manager.onHubsChanged();
    slow.reply(0, "pc_late");
    await turningOn;
    expect(spawned).toEqual([]);
    expect(workspace.disabled()).toEqual(["pc_late"]);
    expect(manager.snapshot("h1").status).toMatchObject({ kind: "error", on: false });
  });

  it("a workspace paired again as another person behind the app's back never starts the first one's helper", async () => {
    const { root, manager } = setup();
    await manager.enable("h1");
    await manager.dispose();
    const next = setup({ root });
    next.workspace.key = "key-of-second";
    await next.manager.start();
    expect(next.spawned).toEqual([]);
    expect(next.manager.snapshot("h1").status).toEqual({ kind: "off" });
  });

  it("a slot that got another workspace while the app was closed never starts the old one's helper", async () => {
    const { root, manager } = setup();
    await manager.enable("h1");
    await manager.dispose();
    const next = setup({ root, address: "http://other.local:4790" });
    await next.manager.start();
    expect(next.spawned).toEqual([]);
    expect(next.manager.snapshot("h1").status).toEqual({ kind: "off" });
  });

  it("restarts the helper of a switch that is still on", async () => {
    const { root, manager, spawned } = setup();
    await manager.enable("h1");
    await manager.dispose();
    const next = setup({ root });
    await next.manager.start();
    expect(must(next.spawned[0]).config).toMatchObject({ computerId: "pc_1", privateKeyB64: must(spawned[0]).config.privateKeyB64 });
    expect(next.workspace.calls).toEqual([]);
  });

  it("signing out while Turn on waits for its answer starts nothing and leaves nothing registered", async () => {
    const slow = slowEnable();
    const { dir, manager, workspace, workspaces, spawned } = setup({ answer: slow.answer });
    const turningOn = manager.enable("h1");
    expect(manager.snapshot("h1").status).toEqual({ kind: "starting" });
    workspaces.delete("h1");
    manager.onHubsChanged();
    slow.reply(0, "pc_late");
    await turningOn;
    expect(spawned).toEqual([]);
    expect(workspace.disabled()).toEqual(["pc_late"]);
    expect(manager.snapshot("h1").status).toEqual({ kind: "off" });
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(false);
  });

  it("On, Off, On before the first answer leaves exactly one registration, whichever answer comes first", async () => {
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      const slow = slowEnable();
      const { manager, workspace, spawned } = setup({ answer: slow.answer });
      const first = manager.enable("h1");
      await manager.disable("h1");
      const second = manager.enable("h1");
      for (const i of order) slow.reply(i, `pc_${String(i)}`);
      await Promise.all([first, second]);
      expect(spawned.map((s) => s.config.computerId)).toEqual(["pc_1"]);
      expect(workspace.disabled()).toEqual(["pc_0"]);
    }
  });

  it("quitting while Turn on waits for its answer keeps the late registration for the next start to turn off", async () => {
    const slow = slowEnable();
    const { root, manager, workspace, spawned } = setup({ answer: slow.answer });
    const turningOn = manager.enable("h1");
    expect(manager.hasLiveChildren()).toBe(true);
    const quit = manager.dispose();
    workspace.live = false;
    slow.reply(0, "pc_late");
    await Promise.all([turningOn, quit]);
    expect(spawned).toEqual([]);
    const next = setup({ root });
    await next.manager.onHubLive("h1");
    expect(next.workspace.disabled()).toEqual(["pc_late"]);
  });

  it("a key that can't be sealed or saved turns the switch off again, here and on the workspace", async () => {
    const broken: KeySeal = {
      ...fakeSeal,
      encrypt: () => {
        throw new Error("the keychain is locked");
      },
    };
    const { manager, workspace, spawned } = setup({ ports: { seal: broken } });
    const res = await manager.enable("h1");
    expect(res).toMatchObject({ ok: false, snapshot: { status: { kind: "error", on: false } } });
    expect(res.ok ? "" : res.message).toBe("Couldn't turn this on: fleetd couldn't save its key on this computer. Check that the disk isn't full and that fleetd can write to its folder.");
    expect(spawned).toEqual([]);
    expect(workspace.disabled()).toEqual(["pc_1"]);
  });

  it.each(["its folder", "its folder and its key"])("a switch turned off offline stays off after a restart when %s turned read-only", async (what) => {
    const { root, dir, manager, workspace } = setup();
    await manager.enable("h1");
    workspace.live = false;
    if (what === "its folder and its key") fs.chmodSync(path.join(dir, "key-h1.bin"), 0o400);
    fs.chmodSync(dir, 0o500);
    try {
      expect((await manager.disable("h1")).snapshot.status).toEqual({ kind: "off" });
      await manager.dispose();
    } finally {
      fs.chmodSync(dir, 0o700);
    }

    const next = setup({ root });
    await next.manager.start();
    expect(next.manager.snapshot("h1").status).toEqual({ kind: "off" });
    expect(next.spawned).toEqual([]);
    expect(next.workspace.disabled()).toEqual(["pc_1"]);
  });

  it("says so when Off can't be saved at all", async () => {
    const { dir, manager, workspace } = setup();
    await manager.enable("h1");
    workspace.live = false;
    // None can be written or deleted, whoever runs this: folders where files belong, and a file where a folder does.
    for (const file of ["key-h1.bin", "state.json"]) {
      fs.rmSync(path.join(dir, file));
      fs.mkdirSync(path.join(dir, file, "x"), { recursive: true });
    }
    fs.rmSync(path.join(dir, "ws-h1"), { recursive: true });
    fs.writeFileSync(path.join(dir, "ws-h1"), "");
    const { status } = (await manager.disable("h1")).snapshot;
    expect(status).toMatchObject({ kind: "error", on: false });
    expect(status.kind === "error" ? status.message : "").toContain("couldn't save that on this computer");
  });

  it("keeps the key in a private file, and touches no OS store, where the app must not use one", async () => {
    const { dir, manager } = setup({ ports: { seal: null } });
    await manager.enable("h1");
    expect(fs.existsSync(path.join(dir, "key-h1.bin"))).toBe(false);
    expect(fs.statSync(path.join(dir, "key-h1.json")).mode & 0o777).toBe(0o600);
  });

  it("the sign follows the helper's own link, not the app's", async () => {
    const { manager, workspace, child } = setup();
    await manager.enable("h1");
    child().state(true);
    workspace.live = false;
    expect(manager.snapshot("h1").status).toEqual({ kind: "idle" });
    workspace.live = true;
    await manager.onHubLive("h1");
    expect(manager.snapshot("h1").status).toEqual({ kind: "idle" });
    child().state(false);
    expect(manager.snapshot("h1").status).toEqual({ kind: "offline", runs: [] });
  });

  it.each(["127.0.0.1:4790", "ws://127.0.0.1:4790/app", "http://127.0.0.1:4790"])("gives the helper an address it can use for a workspace paired as %s", async (address) => {
    const { manager, spawned } = setup({ address });
    await manager.enable("h1");
    expect(personalLinkUrl(must(spawned[0]).config.hubUrl)).toBe("ws://127.0.0.1:4790/personal/link");
  });
});

describe("Stop, in every order of events", () => {
  it("a Stop clicked for a command that has ended reaches nothing that runs since", async () => {
    const { manager, workspace, child } = setup();
    await manager.enable("h1");
    child().state(true, { r_alpha: "Alpha: make" });
    child().state(true, { r_beta: "Beta: git push" });
    await manager.stop("h1", "r_alpha");
    expect(child().stoppedRunIds).toEqual([]);
    expect(workspace.calls.filter((c) => c.tool === "personal_computer_stop")).toEqual([]);
    expect(manager.active().runs.map((run) => run.runId)).toEqual(["r_beta"]);
  });

  it("Stop all in the menu stops each command it lists, by its own id", () => {
    const { tray, menus, stopped } = makeFakeTray();
    const run = { hub: "h1", command: "make", startedAt: "2026-12-24T14:00:00.000Z" };
    tray.update({ runs: [{ ...run, runId: "r_a", bot: "Alpha" }, { ...run, runId: "r_b", bot: "Beta" }] });
    const menu = must(menus.at(-1));
    expect(tray.state().labels).toEqual(expect.arrayContaining(["Alpha is using this computer", "Beta is using this computer"]));
    menu.find((item) => item.label === "Stop Beta")?.click?.();
    expect(stopped).toEqual(["h1 r_b"]);
    menu.find((item) => item.label === "Stop all")?.click?.();
    expect(stopped).toEqual(["h1 r_b", "h1 r_a", "h1 r_b"]);
  });

  it("the menu shows an & in a command or a bot's name", () => {
    const { tray, menus } = makeFakeTray();
    const run = { hub: "h1", command: "make & wait", startedAt: "2026-12-24T14:00:00.000Z" };
    tray.update({ runs: [{ ...run, runId: "r_a", bot: "R&D" }, { ...run, runId: "r_b", bot: "Beta" }] });
    // A native menu draws `&&` as one `&`, and a lone one as nothing.
    expect(must(menus.at(-1)).map((item) => item.label)).toEqual(expect.arrayContaining(["R&&D is using this computer", "make && wait", "Stop R&&D"]));
  });

  it("a stopped command leaves the sign at once and comes back only if it survived", async () => {
    const { manager, child, spawned } = setup({ ports: { stopGraceMs: 30 } });
    await manager.enable("h1");
    child().state(true, { r1: "Alpha: make", r2: "Beta: make" });
    await manager.stop("h1", "r1");
    child().state(true, { r1: "Alpha: make", r2: "Beta: make" });
    expect(manager.active().runs.map((run) => run.runId)).toEqual(["r2"]);
    await vi.waitFor(() => expect(manager.active().runs.map((run) => run.runId)).toEqual(["r1", "r2"]));
    expect(spawned).toHaveLength(1);
  });

  it("a helper silent after a Stop is killed with what it ran, and a new one starts for the same switch", async () => {
    const swept: string[] = [];
    const said: string[] = [];
    const { manager, child, spawned, workspace } = setup({
      ports: { stopGraceMs: 30, shutdownGraceMs: 30, sweepClientRuns: (id) => Promise.resolve({ found: swept.push(id) > 0, sure: false }), mayRemain: (bot) => void said.push(bot) },
    });
    await manager.enable("h1");
    child().state(true, { r1: "Alpha: make" });
    const frozen = child();
    frozen.shutdown = (opts) => void frozen.shutdownCalls.push(opts ?? {});
    await manager.stop("h1", "r1");
    await vi.waitFor(() => expect(spawned).toHaveLength(2));
    expect(frozen.shutdownCalls).toEqual([{ immediate: true }]);
    await vi.waitFor(() => expect(swept).toEqual([must(spawned[0]).config.clientId]));
    await vi.waitFor(() => expect(said).toEqual(["Alpha"]));
    expect(manager.snapshot("h1").notice).toMatchObject({ bot: "Alpha", mayRemain: true });
    expect(must(spawned[1]).config.computerId).toBe("pc_1");
    expect(workspace.disabled()).toEqual([]);
    // Nothing the old one still says counts.
    frozen.state(true, { r1: "Alpha: make" });
    expect(manager.active().runs).toEqual([]);
  });

  it("says when something a stopped command started may still be running, also after Off", async () => {
    const said: string[] = [];
    const { manager, child } = setup({ ports: { mayRemain: (bot) => void said.push(bot) } });
    await manager.enable("h1");
    const helper = child();
    helper.state(true, { r1: "Alpha: make" });
    await manager.stop("h1", "r1");
    helper.state(true, {});
    expect(manager.snapshot("h1").notice).not.toHaveProperty("mayRemain");
    helper.emit({ t: "may_remain", botTitle: "Alpha" });
    expect(said).toEqual(["Alpha"]);
    expect(manager.snapshot("h1").notice).toMatchObject({ bot: "Alpha", mayRemain: true });
    // Another command doesn't take it away.
    helper.state(true, { r2: "Beta: make" });
    expect(manager.snapshot("h1")).toMatchObject({ status: { kind: "in_use" }, notice: { bot: "Alpha", mayRemain: true } });
    // Off ends that one: its answer comes later, and Settings says it too.
    await manager.disable("h1");
    helper.emit({ t: "may_remain", botTitle: "Beta" });
    expect(said).toEqual(["Alpha", "Beta"]);
    expect(manager.snapshot("h1")).toMatchObject({ status: { kind: "off" }, notice: { bot: "Alpha and Beta", mayRemain: true } });
    await manager.enable("h1");
    expect(manager.snapshot("h1").notice).toBeUndefined();
  });

  it("what may still be running isn't said of another workspace in the same slot", async () => {
    const { manager, child, workspace } = setup();
    await manager.enable("h1");
    const helper = child();
    workspace.address = "https://other.example";
    manager.onHubsChanged();
    helper.emit({ t: "may_remain", botTitle: "Alpha" });
    expect(manager.snapshot("h1").notice).toBeUndefined();
  });

  it("a quit right after Off still waits for the helper to end", async () => {
    const { manager, child } = setup({ ports: { shutdownGraceMs: 30, sweepClientRuns: () => Promise.resolve({ found: false, sure: true }) } });
    await manager.enable("h1");
    child().shutdown = () => undefined;
    await manager.disable("h1");
    expect(manager.hasLiveChildren()).toBe(true);
    await manager.dispose();
    expect(manager.hasLiveChildren()).toBe(false);
  });
});

describe("the helper's own process", () => {
  it("trusts the system's private CAs before it opens its link", async () => {
    const order: string[] = [];
    vi.doMock("./trust", () => ({ trustSystemCAs: () => order.push("trust") }));
    vi.doMock("../../../../fleetd/src/personal_computer/child.ts", () => ({ runPersonalComputerChild: () => order.push("run") }));
    await import("./personalComputerChild");
    expect(order).toEqual(["trust", "run"]);
    vi.doUnmock("./trust");
    vi.doUnmock("../../../../fleetd/src/personal_computer/child.ts");
  });
});

describe("macOS screen helper wiring, permissions, and pointer/keys tray state", () => {
  it("resolves the packaged macOS screen helper beside Resources and passes it only on macOS", async () => {
    const bundle = makeTempDir();
    const resources = path.join(bundle, "Contents", "Resources");
    const helpers = path.join(bundle, "Contents", "Helpers");
    const bin = path.join(helpers, "fleetd-mac-screen");
    fs.mkdirSync(resources, { recursive: true });
    fs.mkdirSync(helpers, { recursive: true });
    fs.writeFileSync(bin, "");

    expect(resolvePackagedMacScreenHelperPath(resources)).toBe(bin);

    const mac = setup({
      platform: "darwin",
      ports: { macScreenHelperPath: () => bin, selfBundleId: "sh.fleetd.app" },
    });
    await mac.manager.enable("h1");
    expect(must(mac.spawned[0]).config.macScreenHelperPath).toBe(bin);
    expect(must(mac.spawned[0]).config.selfBundleId).toBe("sh.fleetd.app");

    const lin = setup({
      platform: "linux",
      ports: { macScreenHelperPath: () => bin, selfBundleId: "sh.fleetd.app" },
    });
    await lin.manager.enable("h1");
    expect(must(lin.spawned[0]).config.macScreenHelperPath).toBeUndefined();
    expect(must(lin.spawned[0]).config.selfBundleId).toBeUndefined();
  });

  it("forwards macOS permission_needed messages and preserves inputMode into the tray", async () => {
    const { manager, spawned } = setup({ platform: "darwin" });
    const { tray, created, menus } = makeFakeTray();
    manager.onActiveChange((active) => tray.update(active));
    let asked = 0;
    manager.onPermissionNeeded(() => (asked += 1));

    await manager.enable("h1");
    const child = must(spawned[0]).child;
    child.emit({ t: "ready" });
    child.emit({
      t: "permission_needed",
      missing: ["screen_recording"],
      botTitle: "Studio Bot",
      action: "screenshot",
    });
    expect(asked).toBe(1);

    // When both a command and a pointer_keys run are active, the menu bar highlights Pointer & keys.
    child.emit({
      t: "state",
      connected: true,
      runs: [
        { runId: "r_cmd", botTitle: "Build", summary: "npm test", startedAt: "2026-12-24T14:00:00.000Z", inputMode: "command" },
        { runId: "r_ptr", botTitle: "Studio", summary: "Drag in Figma", startedAt: "2026-12-24T14:00:01.000Z", inputMode: "pointer_keys" },
      ],
    });
    expect(manager.active().runs.find((r) => r.runId === "r_ptr")?.inputMode).toBe("pointer_keys");
    expect(tray.state().title).toBe(" Studio · Pointer & keys +1");
    expect(must(created[0]).tooltip).toContain("Studio is using your pointer and keyboard");
    expect(menus.at(-1)?.some((m) => m.label === "Studio is using your pointer and keyboard")).toBe(true);
  });

  it("keeps a bot's ask for permissions until a window takes it, once, and drops it when the switch goes off", async () => {
    const { manager, spawned } = setup({ platform: "darwin" });
    const ask = (at: number) =>
      must(spawned[at]).child.emit({ t: "permission_needed", missing: ["screen_recording"], botTitle: "Studio Bot", action: "screenshot" });
    await manager.enable("h1");
    // No window is open, so nobody listens.
    ask(0);
    expect(manager.takePermissionPrompt()).toEqual({ missing: ["screen_recording"], botTitle: "Studio Bot", action: "screenshot" });
    expect(manager.takePermissionPrompt()).toBeNull();

    ask(0);
    await manager.disable("h1");
    expect(manager.takePermissionPrompt()).toBeNull();
    await manager.enable("h1");
    expect(manager.takePermissionPrompt()).toBeNull();
  });
});
