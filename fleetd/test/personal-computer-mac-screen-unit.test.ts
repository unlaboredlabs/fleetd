import { describe, expect, test, setSystemTime } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolResult } from "../src/cli/agent_mcp/results.ts";
import { PersonalComputerClient } from "../src/personal_computer/client.ts";
import {
  PC_REFUSE,
  parsePersonalComputerCall,
  pcActionSummary,
  pcMissingPermissionMessage,
  pcScreenInputBannerSummary,
  type PcActiveWork,
  type PcMacPermission,
  type PersonalComputerScreenAction,
} from "../src/shared/personal_computer.ts";
import {
  MacScreenController,
  ProcessMacScreenTransport,
  resolveMacScreenHelperPath,
  type MacScreenHelperRequest,
  type MacScreenHelperResponse,
  type MacScreenTransport,
} from "../src/personal_computer/mac_screen.ts";
import type { PcHubFrame } from "../src/shared/personal_computer_link.ts";

class StubTransport implements MacScreenTransport {
  sent: MacScreenHelperRequest[] = [];
  releasedCalls = 0;
  closed = false;
  handler: (req: MacScreenHelperRequest) => Promise<MacScreenHelperResponse>;

  constructor(handler: (req: MacScreenHelperRequest) => Promise<MacScreenHelperResponse>) {
    this.handler = handler;
  }

  async send(req: MacScreenHelperRequest): Promise<MacScreenHelperResponse> {
    this.sent.push(req);
    return this.handler(req);
  }

  async releaseAndReset(): Promise<{ releasedButtons: number; releasedKeys: number }> {
    this.releasedCalls += 1;
    return { releasedButtons: 1, releasedKeys: 2 };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

test("the helper in the app's own bundle is used only when the app names it", () => {
  const app = mkdtempSync(join(tmpdir(), "fleetd-mac-bundle-"));
  const helper = join(app, "Helpers", "fleetd-mac-screen");
  mkdirSync(join(app, "Helpers"));
  writeFileSync(helper, "");
  const proc = process as { resourcesPath?: string };
  const before = proc.resourcesPath;
  proc.resourcesPath = join(app, "Resources");
  try {
    expect(resolveMacScreenHelperPath()).toBeUndefined();
    expect(resolveMacScreenHelperPath(helper)).toBe(helper);
  } finally {
    if (before === undefined) delete proc.resourcesPath;
    else proc.resourcesPath = before;
    rmSync(app, { recursive: true, force: true });
  }
});

describe("personal_computer macOS screen actions parsing", () => {
  test("parses screenshot, screen_tree, screen_act, and screen_input cleanly", () => {
    expect(parsePersonalComputerCall({ action: "screenshot", app: "TextEdit", maxWidth: 1280 })).toEqual({
      action: "screenshot",
      app: "TextEdit",
      maxWidth: 1280,
    });
    expect(
      parsePersonalComputerCall({
        action: "screen_tree",
        app: "Safari",
        interactiveOnly: true,
        maxDepth: 6,
        maxNodes: 150,
      }),
    ).toEqual({
      action: "screen_tree",
      app: "Safari",
      interactiveOnly: true,
      maxDepth: 6,
      maxNodes: 150,
    });
    expect(
      parsePersonalComputerCall({
        action: "screen_act",
        ref: "s1:e4",
        act: "type",
        text: "hello world",
        replace: false,
      }),
    ).toEqual({
      action: "screen_act",
      ref: "s1:e4",
      act: "type",
      text: "hello world",
      replace: false,
    });
    expect(
      parsePersonalComputerCall({
        action: "screen_input",
        inputKind: "drag",
        app: "Figma",
        x: 100,
        y: 200,
        toX: 300,
        toY: 400,
        button: "left",
      }),
    ).toEqual({
      action: "screen_input",
      inputKind: "drag",
      app: "Figma",
      x: 100,
      y: 200,
      toX: 300,
      toY: 400,
      button: "left",
    });
  });

  test("rejects invalid screen action arguments", () => {
    expect(() => parsePersonalComputerCall({ action: "screenshot", maxWidth: 100 })).toThrow(/maxWidth/);
    expect(() => parsePersonalComputerCall({ action: "screen_act", ref: "s1:e1", act: "type" })).toThrow(/requires text/);
    expect(() => parsePersonalComputerCall({ action: "screen_act", act: "press" })).toThrow(/requires ref/);
    expect(() => parsePersonalComputerCall({ action: "screen_input", inputKind: "click", x: 10 })).toThrow(/numeric x and y/);
    expect(() => parsePersonalComputerCall({ action: "screen_input", inputKind: "drag", x: 1, y: 2 })).toThrow(/toX and toY/);
    expect(() => parsePersonalComputerCall({ action: "screen_input", inputKind: "key" })).toThrow(/requires key/);
    expect(() => parsePersonalComputerCall({ action: "screen_input", inputKind: "type" })).toThrow(/requires text/);
  });

  test("formats plain action summaries, banner labels without coordinates, and missing permission messages", () => {
    expect(pcActionSummary("screenshot", "TextEdit")).toBe("screenshot TextEdit");
    expect(pcActionSummary("screen_tree", "")).toBe("list apps");
    expect(pcActionSummary("screen_act", "press Save")).toBe("app action: press Save");
    expect(pcActionSummary("screen_input", "click in Figma (100, 200)")).toBe("pointer & keys: click in Figma (100, 200)");

    expect(pcScreenInputBannerSummary("click", { app: "Figma" })).toBe("Click in Figma");
    expect(pcScreenInputBannerSummary("drag", { windowTitle: "Canvas" })).toBe("Drag in Canvas");
    expect(pcScreenInputBannerSummary("key", { app: "Figma", key: "Return" })).toBe("Press Return in Figma");
    expect(pcScreenInputBannerSummary("click")).toBe("Click");

    const axMsg = pcMissingPermissionMessage("MacBook Pro", ["accessibility"]);
    expect(axMsg).toContain("Accessibility permission");
    expect(axMsg).toContain("MacBook Pro");
    expect(axMsg).toContain("System Settings");
    expect(axMsg).toContain("Device Control and Data Access");

    const srMsg = pcMissingPermissionMessage("MacBook Pro", ["screen_recording"]);
    expect(srMsg).toContain("Screen Recording permission");
    expect(srMsg).toContain("MacBook Pro");
  });
});

describe("MacScreenController", () => {
  test("refuses all screen actions on Linux without touching transport", async () => {
    const transport = new StubTransport(async () => ({ ok: true }));
    const ctrl = new MacScreenController({
      platform: "linux",
      computerName: "devbox",
      transport,
    });
    const res = await ctrl.handle({ t: "pc_screenshot", id: "1", runId: "r1", botTitle: "Fleetd" });
    expect(res.error).toBe(PC_REFUSE.macOnlyScreen);
    expect(transport.sent).toHaveLength(0);
  });

  test("notifies desktop app and returns plain sentence when Screen Recording or Accessibility is missing", async () => {
    const prompted: { missing: PcMacPermission[]; botTitle: string; action: PersonalComputerScreenAction }[] = [];
    const transport = new StubTransport(async (req) => {
      if (req.cmd === "screenshot") {
        return { ok: false, code: "missing_permission", missing: ["screen_recording"] };
      }
      return { ok: false, code: "missing_permission", missing: ["accessibility"] };
    });

    const ctrl = new MacScreenController({
      platform: "macos",
      computerName: "My Mac",
      transport,
      onPermissionNeeded: (missing, botTitle, action) => prompted.push({ missing, botTitle, action }),
    });

    const sRes = await ctrl.handle({ t: "pc_screenshot", id: "1", runId: "r1", botTitle: "Game Bot" });
    expect(sRes.missingPermissions).toEqual(["screen_recording"]);
    expect(sRes.error).toContain("Screen Recording permission isn't turned on for fleetd on My Mac");

    const tRes = await ctrl.handle({ t: "pc_screen_tree", id: "2", runId: "r2", botTitle: "Game Bot", app: "TextEdit" });
    expect(tRes.missingPermissions).toEqual(["accessibility"]);
    expect(tRes.error).toContain("Accessibility permission isn't turned on for fleetd on My Mac");

    expect(prompted).toEqual([
      { missing: ["screen_recording"], botTitle: "Game Bot", action: "screenshot" },
      { missing: ["accessibility"], botTitle: "Game Bot", action: "screen_tree" },
    ]);
  });

  test("returns screenshot JPEG and agent_mcp formats it as an MCP image block", async () => {
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
    const transport = new StubTransport(async () => ({
      ok: true,
      jpegB64: fakeJpeg,
      width: 1440,
      height: 900,
      imageWidth: 1440,
      imageHeight: 900,
      app: "TextEdit",
      windowTitle: "Untitled.txt",
    }));

    const ctrl = new MacScreenController({ platform: "macos", computerName: "My Mac", transport });
    const res = await ctrl.handle({ t: "pc_screenshot", id: "1", runId: "r1", botTitle: "Fleetd", app: "TextEdit" });
    expect(res.t).toBe("pc_screenshot_result");
    if (res.t !== "pc_screenshot_result") throw new Error("unexpected");
    expect(res.jpegB64).toBe(fakeJpeg);
    expect(res.width).toBe(1440);

    const mcp = toolResult({
      result: {
        jpegB64: res.jpegB64,
        width: res.width,
        height: res.height,
        app: res.app,
        windowTitle: res.windowTitle,
      },
    });
    expect(mcp.isError).toBe(false);
    expect(mcp.content).toHaveLength(2);
    expect(mcp.content[0]).toEqual({ type: "image", data: fakeJpeg, mimeType: "image/jpeg" });
    expect(mcp.content[1]?.type).toBe("text");
    expect(String(mcp.content[1]?.text)).not.toContain(fakeJpeg);
    expect(String(mcp.content[1]?.text)).toContain("TextEdit");
  });

  test("propagates password-field and screen-lock refusals untouched", async () => {
    const transport = new StubTransport(async (req) => {
      if (req.cmd === "act") return { ok: false, code: "forbidden", error: PC_REFUSE.secureField };
      return { ok: false, code: "screen_locked", error: PC_REFUSE.screenLocked };
    });
    const ctrl = new MacScreenController({ platform: "macos", computerName: "My Mac", transport });

    const actRes = await ctrl.handle({
      t: "pc_screen_act",
      id: "1",
      runId: "r1",
      botTitle: "Fleetd",
      ref: "s1:e2",
      act: "type",
      text: "secret",
    });
    expect(actRes.error).toBe(PC_REFUSE.secureField);

    const treeRes = await ctrl.handle({ t: "pc_screen_tree", id: "2", runId: "r2", botTitle: "Fleetd", app: "Safari" });
    expect(treeRes.error).toBe(PC_REFUSE.screenLocked);
  });

  test("Stop releases held keys/buttons both after mouse_down/key_down and during an in-flight input call", async () => {
    let resolveDrag!: (res: MacScreenHelperResponse) => void;
    const transport = new StubTransport(async (req) => {
      if (req.inputKind === "mouse_down") return { ok: true, inputKind: "mouse_down", held: true };
      if (req.inputKind === "drag") {
        return new Promise((resolve) => {
          resolveDrag = resolve;
        });
      }
      return { ok: true };
    });

    const ctrl = new MacScreenController({ platform: "macos", computerName: "My Mac", transport });

    // Case 1: button held across calls, then Stop pressed.
    const downRes = await ctrl.handle({
      t: "pc_screen_input",
      id: "1",
      runId: "r1",
      botTitle: "Fleetd",
      inputKind: "mouse_down",
      x: 50,
      y: 50,
    });
    expect(downRes.t).toBe("pc_screen_input_result");
    expect(ctrl.hasHeldInput()).toBe(true);

    const stoppedHeld = await ctrl.stop();
    expect(stoppedHeld).toBe(true);
    expect(ctrl.hasHeldInput()).toBe(false);
    expect(transport.releasedCalls).toBe(1);

    // Case 2: drag in flight, then Stop pressed.
    const dragPromise = ctrl.handle({
      t: "pc_screen_input",
      id: "2",
      runId: "r2",
      botTitle: "Fleetd",
      inputKind: "drag",
      x: 10,
      y: 10,
      toX: 200,
      toY: 200,
    });
    await new Promise((r) => setTimeout(r, 10));
    const stoppedDrag = await ctrl.stop("r2");
    expect(stoppedDrag).toBe(true);
    expect(transport.releasedCalls).toBe(2);

    resolveDrag({ ok: false, code: "stopped", error: PC_REFUSE.stoppedByPerson });
    const dragRes = await dragPromise;
    expect(dragRes.stoppedByPerson).toBe(true);
    expect(dragRes.error).toBe(PC_REFUSE.stoppedByPerson);

    await ctrl.shutdown();
    expect(transport.closed).toBe(true);
  });

  test("Stop cancels queued screen frames before they dispatch to the helper (M3/M11)", async () => {
    const sent: string[] = [];
    const transport = new StubTransport(async (req) => {
      sent.push(req.cmd);
      if (req.cmd === "tree") {
        return new Promise<MacScreenHelperResponse>(() => {});
      }
      return { ok: true };
    });

    const ctrl = new MacScreenController({ platform: "macos", computerName: "My Mac", transport });
    const first = ctrl.handle({ t: "pc_screen_tree", id: "a", runId: "a", botTitle: "Docs" });
    await Promise.resolve();
    const second = ctrl.handle({
      t: "pc_screen_input",
      id: "b",
      runId: "b",
      botTitle: "Docs",
      inputKind: "click",
      x: 12,
      y: 14,
    });

    const stopped = await ctrl.stop();
    expect(stopped).toBe(true);
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.stoppedByPerson).toBe(true);
    expect(r2.stoppedByPerson).toBe(true);
    expect(sent).toEqual(["tree"]);
    expect(transport.releasedCalls).toBe(1);
  });

  test("keeps held state and releases on Stop when one of multiple held keys or mouse buttons is released (M4/M12)", async () => {
    // Reproduces both omitting `held` on key_up/mouse_up and returning `held: true` while another stays down.
    const transport = new StubTransport(async (req) => ({
      ok: true,
      ...(typeof req.inputKind === "string" && req.inputKind.endsWith("down") ? { held: true } : {}),
    }));
    const ctrl = new MacScreenController({ platform: "macos", computerName: "My Mac", transport });

    await ctrl.handle({ t: "pc_screen_input", id: "1", runId: "1", botTitle: "Docs", inputKind: "key_down", key: "a" });
    await ctrl.handle({ t: "pc_screen_input", id: "2", runId: "2", botTitle: "Docs", inputKind: "key_down", key: "b" });
    const upB = await ctrl.handle({
      t: "pc_screen_input",
      id: "3",
      runId: "3",
      botTitle: "Docs",
      inputKind: "key_up",
      key: "b",
    });
    expect(upB.t).toBe("pc_screen_input_result");
    if (upB.t === "pc_screen_input_result") expect(upB.held).toBe(true);
    expect(ctrl.hasHeldInput()).toBe(true);

    const stopped = await ctrl.stop();
    expect(stopped).toBe(true);
    expect(ctrl.hasHeldInput()).toBe(false);
    expect(transport.releasedCalls).toBe(1);

    // Also test mouse button + key held together, releasing only the mouse button.
    await ctrl.handle({
      t: "pc_screen_input",
      id: "4",
      runId: "4",
      botTitle: "Docs",
      inputKind: "mouse_down",
      button: "left",
      x: 10,
      y: 10,
    });
    await ctrl.handle({ t: "pc_screen_input", id: "5", runId: "5", botTitle: "Docs", inputKind: "key_down", key: "shift" });
    await ctrl.handle({
      t: "pc_screen_input",
      id: "6",
      runId: "6",
      botTitle: "Docs",
      inputKind: "mouse_up",
      button: "left",
      x: 10,
      y: 10,
    });
    expect(ctrl.hasHeldInput()).toBe(true);
    await ctrl.handle({ t: "pc_screen_input", id: "7", runId: "7", botTitle: "Docs", inputKind: "key_up", key: "shift" });
    expect(ctrl.hasHeldInput()).toBe(false);
  });

  test("forwards app and windowTitle on screen_input so the helper can verify target focus (M5)", async () => {
    const transport = new StubTransport(async () => ({ ok: true }));
    const ctrl = new MacScreenController({ platform: "macos", computerName: "My Mac", transport });
    await ctrl.handle({
      t: "pc_screen_input",
      id: "a",
      runId: "a",
      botTitle: "Docs",
      inputKind: "type",
      app: "TextEdit",
      windowTitle: "Draft",
      text: "hello",
    });
    expect(transport.sent[0]).toMatchObject({
      cmd: "input",
      inputKind: "type",
      app: "TextEdit",
      windowTitle: "Draft",
      text: "hello",
    });
  });

  test("terminates a hung helper process on request timeout before rejecting (M8)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleetd-mac-helper-timeout-"));
    try {
      const bin = join(dir, "hang-helper.sh");
      writeFileSync(bin, "#!/bin/sh\nwhile read -r line; do sleep 30; done\n", "utf8");
      chmodSync(bin, 0o755);

      const transport = new ProcessMacScreenTransport(bin);
      const ctrl = new MacScreenController({
        platform: "macos",
        computerName: "My Mac",
        transport,
        timeoutMs: 120,
      });

      const res = await ctrl.handle({
        t: "pc_screen_tree",
        id: "t1",
        runId: "t1",
        botTitle: "Docs",
        app: "Finder",
      });
      expect(res.error).toContain("Timed out");
      const proc = (transport as unknown as { proc: { pid?: number; exitCode: number | null } | null }).proc;
      expect(proc).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("distinguishes lead stop from person stop on in-flight and queued screen frames (M9)", async () => {
    const transport = new StubTransport(async () => new Promise<MacScreenHelperResponse>(() => {}));
    const ctrl = new MacScreenController({ platform: "macos", computerName: "My Mac", transport });
    const first = ctrl.handle({ t: "pc_screen_tree", id: "1", runId: "r1", botTitle: "Docs" });
    await Promise.resolve();
    const second = ctrl.handle({ t: "pc_screenshot", id: "2", runId: "r2", botTitle: "Docs" });

    const stopped = await ctrl.stop(undefined, false);
    expect(stopped).toBe(true);
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.stoppedByLead).toBe(true);
    expect(r1.stoppedByPerson).toBeUndefined();
    expect(r1.error).toBe(PC_REFUSE.stoppedByLead);
    expect(r2.stoppedByLead).toBe(true);
    expect(r2.stoppedByPerson).toBeUndefined();
    expect(r2.error).toBe(PC_REFUSE.stoppedByLead);
  });

  test("Node timeout escalation with queued input (M17)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleetd-mac-helper-sigkill-"));
    try {
      const bin = join(dir, "sigterm-ignore-helper.py");
      writeFileSync(
        bin,
        [
          "#!/usr/bin/env python3",
          "import sys, signal, json",
          "signal.signal(signal.SIGTERM, signal.SIG_IGN)",
          "for line in sys.stdin:",
          '    r = json.loads(line)',
          '    if r["cmd"] == "tree":',
          "        signal.pause()",
          '    print(json.dumps({"id": r["id"], "ok": True}), flush=True)',
          '    if r["cmd"] == "quit":',
          "        break",
          "",
        ].join("\n"),
        "utf8",
      );
      chmodSync(bin, 0o755);

      const transport = new ProcessMacScreenTransport(bin);
      const ctrl = new MacScreenController({
        platform: "macos",
        computerName: "My Mac",
        transport,
        timeoutMs: 250,
      });

      const [first, second] = await Promise.all([
        ctrl.handle({ t: "pc_screen_tree", id: "a", runId: "a", botTitle: "Docs", app: "TextEdit" }),
        ctrl.handle({ t: "pc_screen_input", id: "b", runId: "b", botTitle: "Docs", inputKind: "click", x: 12, y: 14 }),
      ]);
      await ctrl.shutdown();

      expect(first.error).toContain("Timed out");
      expect(second.error).toBeUndefined();
      expect(second.t).toBe("pc_screen_input_result");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("Stop of a held button lets go of it and leaves every other bot's work and a newer hold alone", async () => {
  let finishShot!: (res: MacScreenHelperResponse) => void;
  const transport = new StubTransport((req) =>
    req.cmd === "screenshot" ? new Promise((resolve) => (finishShot = resolve)) : Promise.resolve({ ok: true, held: true }),
  );
  const home = mkdtempSync(join(tmpdir(), "fleetd-mac-hold-"));
  const client = new PersonalComputerClient(
    { hubUrl: "http://127.0.0.1:1", computerId: "pc_1", name: "devbox", platform: "macos", dataDir: home, privateKeyB64: "", pubKey: "", parentPid: process.pid },
    { macScreen: new MacScreenController({ platform: "macos", computerName: "devbox", transport }), homeDir: home },
  );
  // What the workspace's link and the sign reach.
  const inside = client as unknown as {
    handleFrame(frame: PcHubFrame): void;
    currentRuns(): PcActiveWork[];
    activeRuns: Map<string, { done: Promise<void> }>;
  };
  const shown = () => inside.currentRuns().map((run) => `${run.botTitle} ${run.runId}`);
  const hold = async (runId: string) => {
    inside.handleFrame({ t: "pc_screen_input", id: runId, runId, botTitle: "Editor", inputKind: "mouse_down", x: 1, y: 1 });
    await inside.activeRuns.get(runId)?.done;
  };
  const build = crypto.randomUUID();
  try {
    inside.handleFrame({ t: "pc_run", id: "a", runId: build, botTitle: "Build", command: "tail -f /dev/null", timeoutSec: 30 });
    await hold("hold1");
    inside.handleFrame({ t: "pc_screenshot", id: "c", runId: "shot", botTitle: "Watcher" });
    expect(shown()).toEqual([`Build ${build}`, "Watcher shot", "Editor hold1"]);

    expect(await client.stopWork("hold1")).toBe(true);
    expect(transport.releasedCalls).toBe(1);
    expect(shown()).toEqual([`Build ${build}`, "Watcher shot"]);
    const shot = inside.activeRuns.get("shot")?.done;
    finishShot({ ok: true });
    await shot;

    // The next one says it was stopped, and holds nothing.
    await hold("told");
    await hold("hold2");
    // The workspace passes the same Stop on, later.
    await client.stopWork("hold1");
    expect(shown()).toEqual([`Build ${build}`, "Editor hold2"]);
    expect(transport.releasedCalls).toBe(1);
  } finally {
    await client.shutdown();
    rmSync(home, { recursive: true, force: true });
  }
});

test("the person's Stop of a key held between two actions is told to that bot with its next one, once", async () => {
  let slow = false;
  const transport = new StubTransport((req) => (slow ? new Promise(() => {}) : Promise.resolve({ ok: true, held: req.cmd === "input" })));
  const home = mkdtempSync(join(tmpdir(), "fleetd-mac-told-"));
  const client = new PersonalComputerClient(
    { hubUrl: "http://127.0.0.1:1", computerId: "pc_1", name: "devbox", platform: "macos", dataDir: home, privateKeyB64: "", pubKey: "", parentPid: process.pid },
    { macScreen: new MacScreenController({ platform: "macos", computerName: "devbox", transport }), homeDir: home },
  );
  const inside = client as unknown as { handleFrame(frame: PcHubFrame): void; send(frame: object): boolean; activeRuns: Map<string, { done: Promise<void> }> };
  const told = new Map<string, boolean>();
  inside.send = (frame) => {
    const reply = frame as { runId: string; stoppedByPerson?: boolean };
    told.set(reply.runId, reply.stoppedByPerson === true);
    return true;
  };
  const call = async (runId: string, botTitle: string, hold = false) => {
    inside.handleFrame(
      hold
        ? { t: "pc_screen_input", id: runId, runId, botTitle, inputKind: "key_down", key: "shift" }
        : { t: "pc_screen_tree", id: runId, runId, botTitle, app: "TextEdit" },
    );
    await inside.activeRuns.get(runId)?.done;
    return told.get(runId);
  };
  try {
    expect(await call("hold1", "Editor", true)).toBe(false);
    await client.stopWork("hold1", true);
    expect([await call("other", "Watcher"), await call("next", "Editor"), await call("after", "Editor")]).toEqual([false, true, false]);
    // The workspace's own Stop, or one long ago, is not.
    await call("hold2", "Editor", true);
    await client.stopWork(undefined, false);
    expect(await call("next2", "Editor")).toBe(false);
    await call("hold3", "Editor", true);
    await client.stopWork(undefined, true);
    setSystemTime(Date.now() + 60_000);
    expect(await call("next3", "Editor")).toBe(false);
    // One that was looking at the screen hears it from that look. Another bot's action tells it nothing.
    for (const [bot, running, next] of [["Editor", "look", false], ["Watcher", "click", true]] as const) {
      await call(`hold-${running}`, "Editor", true);
      slow = true;
      const stopped = running === "look" ? call(running, bot) : call(running, bot, true);
      await client.stopWork(undefined, true);
      expect(await stopped).toBe(true);
      slow = false;
      expect(await call(`next-${running}`, "Editor")).toBe(next);
    }
  } finally {
    setSystemTime();
    await client.shutdown();
    rmSync(home, { recursive: true, force: true });
  }
});

test("Stop of everything lets go of a held key at once, not once a command that is slow to end is over", async () => {
  const transport = new StubTransport(() => Promise.resolve({ ok: true, held: true }));
  const home = mkdtempSync(join(tmpdir(), "fleetd-mac-hold-"));
  const client = new PersonalComputerClient(
    { hubUrl: "http://127.0.0.1:1", computerId: "pc_1", name: "devbox", platform: "macos", dataDir: home, privateKeyB64: "", pubKey: "", parentPid: process.pid },
    { macScreen: new MacScreenController({ platform: "macos", computerName: "devbox", transport }), homeDir: home },
  );
  const inside = client as unknown as { handleFrame(frame: PcHubFrame): void; activeRuns: Map<string, object> };
  let commandOver!: () => void;
  const done = new Promise<void>((resolve) => (commandOver = resolve));
  try {
    inside.handleFrame({ t: "pc_screen_input", id: "h", runId: "h", botTitle: "Editor", inputKind: "key_down", key: "shift" });
    await (inside.activeRuns.get("h") as { done: Promise<void> }).done;
    inside.activeRuns.set("slow", { runId: "slow", botTitle: "Build", summary: "sudo sleep 60", startedAt: "", stop: () => Promise.resolve({ found: true, sure: false }), done });
    const stopping = client.stopWork();
    await new Promise((r) => setTimeout(r, 20));
    expect(transport.releasedCalls).toBe(1);
    inside.activeRuns.delete("slow");
    commandOver();
    expect(await stopping).toBe(true);
    expect(transport.releasedCalls).toBe(1);
  } finally {
    commandOver();
    await client.shutdown();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a helper that shuts down kills its commands before it says anything to an app that may be gone", async () => {
  const home = mkdtempSync(join(tmpdir(), "fleetd-pc-bye-"));
  const said: number[] = [];
  const client = new PersonalComputerClient(
    { hubUrl: "http://127.0.0.1:1", computerId: "pc_1", name: "devbox", platform: "linux", dataDir: home, privateKeyB64: "", pubKey: "", parentPid: process.pid },
    { homeDir: home, onState: ({ runs }) => void said.push(runs.length) },
  );
  try {
    (client as unknown as { handleFrame(frame: PcHubFrame): void }).handleFrame({ t: "pc_run", id: "a", runId: crypto.randomUUID(), botTitle: "Build", command: "tail -f /dev/null", timeoutSec: 30 });
    said.length = 0;
    await client.shutdown();
    expect(said.length).toBeGreaterThan(0);
    expect(said.filter((runs) => runs > 0)).toEqual([]);
  } finally {
    await client.shutdown();
    rmSync(home, { recursive: true, force: true });
  }
});

describe("macOS helper env, idle & disconnect release, and option redaction", () => {
  test("ProcessMacScreenTransport forwards FLEETD_SELF_PID and FLEETD_SELF_BUNDLE_ID to the helper", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleetd-mac-env-"));
    try {
      const bin = join(dir, "echo-env-helper.py");
      writeFileSync(
        bin,
        [
          "#!/usr/bin/env python3",
          "import os, sys, json",
          "for line in sys.stdin:",
          "    r = json.loads(line)",
          '    print(json.dumps({"id": r["id"], "ok": True, "app": os.environ.get("FLEETD_SELF_BUNDLE_ID", ""), "windowTitle": os.environ.get("FLEETD_SELF_PID", "")}), flush=True)',
          '    if r.get("cmd") == "quit":',
          "        break",
          "",
        ].join("\n"),
        "utf8",
      );
      chmodSync(bin, 0o755);

      const transport = new ProcessMacScreenTransport(bin, { selfPid: 54321, selfBundleId: "sh.fleetd.app" });
      try {
        const res = await transport.send({ id: "env1", cmd: "tree" }, 5000);
        expect(res.ok).toBe(true);
        expect(res.app).toBe("sh.fleetd.app");
        expect(res.windowTitle).toBe("54321");
      } finally {
        await transport.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("MacScreenController auto-releases held input after idle timeout and notifies onHeldReleased", async () => {
    const transport = new StubTransport(async (req) => ({
      ok: true,
      ...(req.inputKind === "key_down" ? { held: true } : {}),
    }));
    let notified = 0;
    const ctrl = new MacScreenController({
      platform: "macos",
      computerName: "My Mac",
      transport,
      heldIdleMs: 40,
      onHeldReleased: () => {
        notified += 1;
      },
    });
    try {
      await ctrl.handle({ t: "pc_screen_input", id: "k1", runId: "k1", botTitle: "Docs", inputKind: "key_down", key: "shift" });
      expect(ctrl.hasHeldInput()).toBe(true);
      await new Promise((r) => setTimeout(r, 90));
      expect(ctrl.hasHeldInput()).toBe(false);
      expect(transport.releasedCalls).toBe(1);
      expect(notified).toBe(1);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("a held key is let go once idle also when the last queued call was stopped before it ran", async () => {
    let finishKeyDown: (() => void) | undefined;
    const transport = new StubTransport(
      (req) =>
        new Promise((resolve) => {
          finishKeyDown = () => resolve({ ok: true, held: true });
          if (req.cmd !== "input") throw new Error("the stopped call must not run");
        }),
    );
    const ctrl = new MacScreenController({ platform: "macos", computerName: "My Mac", transport, heldIdleMs: 40 });
    try {
      const down = ctrl.handle({ t: "pc_screen_input", id: "A", runId: "A", botTitle: "Docs", inputKind: "key_down", key: "shift" });
      const tree = ctrl.handle({ t: "pc_screen_tree", id: "B", runId: "B", botTitle: "Docs", app: "TextEdit" });
      await Promise.resolve();
      expect(await ctrl.stop("B")).toBe(true);
      finishKeyDown?.();
      expect((await down).error).toBeUndefined();
      expect((await tree).stoppedByPerson).toBe(true);
      expect(ctrl.hasHeldInput()).toBe(true);
      await new Promise((r) => setTimeout(r, 90));
      expect(ctrl.hasHeldInput()).toBe(false);
      expect(transport.releasedCalls).toBe(1);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("PersonalComputerClient redacts choose option and type text in on-computer banner summaries, and ends every screen call and releases held input on disconnect", async () => {
    const seenSummaries: string[] = [];
    const transport = new StubTransport(async (req) => ({
      ok: true,
      ...(req.inputKind === "key_down" ? { held: true } : {}),
    }));
    let closeSocket: ((code: number, reason: string) => void) | undefined;
    class FakeWs {
      readyState = 1;
      private listeners = new Map<string, ((ev: unknown) => void)[]>();
      constructor() {
        closeSocket = (code, reason) => {
          this.readyState = 3;
          for (const fn of this.listeners.get("close") ?? []) fn({ code, reason });
        };
      }
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      send() {}
      close() {}
    }
    const home = mkdtempSync(join(tmpdir(), "fleetd-mac-redact-"));
    const client = new PersonalComputerClient(
      {
        hubUrl: "http://127.0.0.1:1",
        computerId: "pc_1",
        name: "devbox",
        platform: "macos",
        dataDir: home,
        privateKeyB64: Buffer.alloc(32, 1).toString("base64"),
        pubKey: Buffer.alloc(32, 2).toString("base64"),
        parentPid: process.pid,
      },
      {
        WebSocket: FakeWs as unknown as NonNullable<ConstructorParameters<typeof PersonalComputerClient>[1]>["WebSocket"],
        macScreen: new MacScreenController({ platform: "macos", computerName: "devbox", transport, heldIdleMs: 0 }),
        homeDir: home,
        reconnectBaseMs: 60_000,
        reconnectMaxMs: 60_000,
        onState: ({ runs }) => {
          for (const run of runs) seenSummaries.push(run.summary);
        },
      },
    );
    const inside = client as unknown as {
      handleFrame(frame: PcHubFrame): void;
      activeRuns: Map<string, { done: Promise<void> }>;
      currentRuns(): PcActiveWork[];
    };
    try {
      client.start();
      inside.handleFrame({
        t: "pc_screen_act",
        id: "a1",
        runId: "a1",
        botTitle: "Docs",
        ref: "s1:e4",
        act: "choose",
        option: "Secret Bank Account",
      });
      await inside.activeRuns.get("a1")?.done;

      inside.handleFrame({
        t: "pc_screen_act",
        id: "a2",
        runId: "a2",
        botTitle: "Docs",
        ref: "s1:e5",
        act: "type",
        text: "my secret value",
      });
      await inside.activeRuns.get("a2")?.done;

      expect(seenSummaries.some((s) => s.includes("Secret Bank Account"))).toBe(false);
      expect(seenSummaries.some((s) => s.includes("my secret value"))).toBe(false);
      expect(seenSummaries).toContain("app action: choose s1:e4: 19 characters");
      expect(seenSummaries).toContain("app action: type s1:e5: 15 characters");

      // Hold a key and drop the socket: held input must be released and cleared from the sign.
      inside.handleFrame({
        t: "pc_screen_input",
        id: "k1",
        runId: "k1",
        botTitle: "Docs",
        inputKind: "key_down",
        key: "shift",
      });
      await inside.activeRuns.get("k1")?.done;
      expect(inside.currentRuns().some((r) => r.inputMode === "pointer_keys")).toBe(true);

      closeSocket?.(1006, "network lost");
      await new Promise((r) => setTimeout(r, 20));
      expect(transport.releasedCalls).toBe(1);
      expect(inside.currentRuns()).toEqual([]);

      // Drop it again while an app is slow to read and a key press waits behind: the press never happens.
      let finishTree: (() => void) | undefined;
      transport.handler = (req) =>
        req.cmd === "tree"
          ? new Promise((resolve) => {
              finishTree = () => resolve({ ok: true });
            })
          : Promise.resolve({ ok: true, held: true });
      const before = transport.sent.length;
      client["connect"]();
      inside.handleFrame({ t: "pc_screen_tree", id: "t1", runId: "t1", botTitle: "Docs", app: "TextEdit" });
      inside.handleFrame({ t: "pc_screen_input", id: "k2", runId: "k2", botTitle: "Docs", inputKind: "key_down", key: "shift" });
      const waiting = [...inside.activeRuns.values()].map((run) => run.done);
      expect(waiting).toHaveLength(2);
      await Promise.resolve();
      closeSocket?.(1006, "network lost");
      finishTree?.();
      await Promise.all(waiting);
      expect(transport.sent.slice(before).map((req) => req.cmd)).toEqual(["tree"]);
      expect(inside.currentRuns()).toEqual([]);
    } finally {
      await client.shutdown();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
