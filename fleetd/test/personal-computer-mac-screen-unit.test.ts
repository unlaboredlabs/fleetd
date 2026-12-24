import { describe, expect, test } from "bun:test";
import { toolResult } from "../src/cli/agent_mcp/results.ts";
import {
  PC_REFUSE,
  parsePersonalComputerCall,
  pcActionSummary,
  pcMissingPermissionMessage,
  pcScreenInputBannerSummary,
  type PcMacPermission,
  type PersonalComputerScreenAction,
} from "../src/shared/personal_computer.ts";
import {
  MacScreenController,
  type MacScreenHelperRequest,
  type MacScreenHelperResponse,
  type MacScreenTransport,
} from "../src/personal_computer/mac_screen.ts";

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
});
