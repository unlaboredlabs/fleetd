// End-to-end tests for macOS screen and app control over a person's own computer:
// hub authorization & refusals, `/personal/link` round-trip, `MacScreenController` integration in
// `PersonalComputerClient`, `agent-mcp` JPEG image result block, missing-permission walkthrough notification,
// password-field & lock-screen protection, Stop releasing held keys/buttons & dropping late results,
// switch-off dropping late results, Activity logging (with no local activity.jsonl), and Linux refusal.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolResult } from "../src/cli/agent_mcp/results.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { chat } from "../src/hub/chat/index.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { leadCalls, type LeadCall } from "../src/hub/lead_calls/index.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import {
  personalComputerLinkArea,
  wirePersonalComputers,
} from "../src/hub/personal_computers/index.ts";
import { register as registerPersonalComputers } from "../src/hub/personal_computers/tools.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { PersonalComputerClient } from "../src/personal_computer/client.ts";
import { generatePersonalComputerKey } from "../src/personal_computer/key.ts";
import {
  MacScreenController,
  type MacScreenHelperRequest,
  type MacScreenHelperResponse,
  type MacScreenTransport,
} from "../src/personal_computer/mac_screen.ts";
import type { PersonRef, ProjectRef } from "../src/shared/contracts.ts";
import {
  PC_REFUSE,
  type PcActiveWork,
  type PcMacPermission,
  type PersonalComputerPlatform,
  type PersonalComputerScreenAction,
} from "../src/shared/personal_computer.ts";
import { caller, testHub } from "./hub-helpers.ts";
import { answering } from "./lead-input.ts";

const BOT: ProjectRef = { machineId: "devbox", projectId: "studio" };
const THREAD = { machineId: BOT.machineId, threadId: "th-lead-screen" };
const ALICE: PersonRef = { personId: "p_alice_mac", name: "Alice" };
const BOB: PersonRef = { personId: "p_bob_mac", name: "Bob" };

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

class StubMacTransport implements MacScreenTransport {
  readonly requests: MacScreenHelperRequest[] = [];
  releaseCalls: boolean[] = [];
  closed = false;
  handler: (req: MacScreenHelperRequest) => Promise<MacScreenHelperResponse> | MacScreenHelperResponse = () => ({
    ok: true,
  });

  async send(req: MacScreenHelperRequest): Promise<MacScreenHelperResponse> {
    this.requests.push(req);
    return await this.handler(req);
  }

  async releaseAndReset(inFlight: boolean): Promise<{ releasedButtons: number; releasedKeys: number }> {
    this.releaseCalls.push(inFlight);
    return { releasedButtons: 1, releasedKeys: 1 };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function setupRig() {
  const th = testHub(Date.now());
  const { hub } = th;
  const tools = new Registry();
  const root = mkdtempSync(join(tmpdir(), "fleetd-pc-mac-test-"));
  registerPersonalComputers(tools);
  wirePersonalComputers(hub);

  hub.db.conn
    .query("INSERT OR REPLACE INTO people (person_id, name, role, created_ms) VALUES (?1, ?2, 'owner', 1), (?3, ?4, 'member', 2)")
    .run(ALICE.personId, ALICE.name, BOB.personId, BOB.name);

  store(hub).projectsUpsertMany(BOT.machineId, [
    {
      ...BOT,
      title: "Studio Bot",
      workspaceRoot: join(root, "workspace-studio"),
      lastActivityAt: new Date(hub.clock.now()).toISOString(),
      threads: { failed: 0, idle: 0, running: 0, waiting: 0 },
    } as never,
  ]);
  new LeadRecords(hub.db).leadPut({
    projectRef: BOT,
    threadId: THREAD.threadId,
    sessionGeneration: 1,
    startedAt: new Date(hub.clock.now()).toISOString(),
  });

  const server = serve(hub, tools, 0);
  const hubUrl = `http://127.0.0.1:${server.port}`;

  cleanups.push(async () => {
    hub.shutdown.abort();
    await stop(server);
    th.done();
    rmSync(root, { recursive: true, force: true });
  });

  const callTool = async <T,>(
    c: ReturnType<typeof caller>,
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> => {
    const out = await tools.call(hub, c, name, args);
    if ("error" in out) throw new Error(`Tool ${name} failed: ${JSON.stringify(out.error)}`);
    return out.output as T;
  };

  const enableComputer = async (person: PersonRef, name: string, platform: PersonalComputerPlatform) => {
    const keys = generatePersonalComputerKey();
    const res = await callTool<{
      computer: { computerId: string; name: string; platform: PersonalComputerPlatform; online: boolean };
    }>(caller("operate", true, person), "personal_computer_enable", {
      name,
      platform,
      pubKey: keys.pubKey,
    });
    const homeDir = join(root, `home-${res.computer.computerId}`);
    const dataDir = join(root, `data-${res.computer.computerId}`);
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    return { ...res.computer, ...keys, homeDir, dataDir };
  };

  const connectComputer = async (
    comp: {
      computerId: string;
      name: string;
      platform: PersonalComputerPlatform;
      privateKeyB64: string;
      pubKey: string;
      homeDir: string;
      dataDir: string;
    },
    transport?: StubMacTransport,
  ) => {
    const permissionPrompts: { missing: PcMacPermission[]; botTitle: string; action: PersonalComputerScreenAction }[] = [];
    const activeStates: (PcActiveWork | null)[] = [];
    const macScreen = transport
      ? new MacScreenController({
          platform: comp.platform,
          computerName: comp.name,
          transport,
          onPermissionNeeded: (missing, botTitle, action) => {
            permissionPrompts.push({ missing, botTitle, action });
          },
        })
      : undefined;
    const client = new PersonalComputerClient(
      {
        hubUrl,
        computerId: comp.computerId,
        name: comp.name,
        platform: comp.platform,
        dataDir: comp.dataDir,
        privateKeyB64: comp.privateKeyB64,
        pubKey: comp.pubKey,
        parentPid: process.pid,
      },
      {
        homeDir: comp.homeDir,
        reconnectBaseMs: 50,
        reconnectMaxMs: 200,
        ...(macScreen ? { macScreen } : {}),
        onState: (s) => activeStates.push(s.runs[0] ?? null),
        onPermissionNeeded: (info) => permissionPrompts.push(info),
      },
    );
    cleanups.push(async () => {
      await client.shutdown(false);
    });
    client.start();
    await waitFor(() => personalComputerLinkArea(hub).isOnline(comp.computerId));
    return { client, permissionPrompts, activeStates };
  };

  const callAsLead = async (
    args: Record<string, unknown>,
    threadId: string | null = THREAD.threadId,
  ): Promise<{ id: string; result?: Record<string, unknown>; error?: { code: string; message: string } }> =>
    (await leadCalls(hub).answer(BOT.machineId, {
      id: crypto.randomUUID(),
      cwd: join(root, "workspace-studio"),
      ...(threadId !== null ? { threadId } : {}),
      call: { op: "personal_computer", ...args } as LeadCall,
    })) as { id: string; result?: Record<string, unknown>; error?: { code: string; message: string } };

  return { hub, callTool, enableComputer, connectComputer, callAsLead };
}

describe("macOS personal computer screen and app control", () => {
  test("runs screenshot, accessibility tree, headless act, and pointer fallback end to end while recording Activity and local history", async () => {
    const rig = setupRig();
    const aliceMac = await rig.enableComputer(ALICE, "Alice MacBook Pro", "macos");
    const transport = new StubMacTransport();
    const { activeStates } = await rig.connectComputer(aliceMac, transport);

    const aliceMsg = chat(rig.hub).add(BOT, {
      author: "human",
      person: ALICE,
      text: "Inspect TextEdit and click Save",
      delivery: "turn",
    }).message;
    answering(rig.hub, BOT, aliceMsg);

    // 1. Screenshot returns JPEG + logical coordinates and formats as MCP image block.
    transport.handler = (req) => {
      if (req.cmd === "screenshot") {
        return {
          id: req.id,
          ok: true,
          jpegB64: Buffer.from("fake-jpeg").toString("base64"),
          width: 1440,
          height: 900,
          imageWidth: 1280,
          imageHeight: 800,
          app: "TextEdit",
          windowTitle: "Untitled",
          coordinateSpace: "logical_points",
        };
      }
      if (req.cmd === "tree") {
        return {
          id: req.id,
          ok: true,
          snapshotId: "s1",
          app: "TextEdit",
          bundleId: "com.apple.TextEdit",
          pid: 4242,
          windowTitle: "Untitled",
          nodeCount: 2,
          truncated: false,
          tree: {
            role: "AXWindow",
            title: "Untitled",
            children: [
              { ref: "s1:e1", role: "AXButton", title: "Save", actions: ["AXPress"] },
              { role: "AXSecureTextField", secure: true, redacted: true },
            ],
          },
        };
      }
      if (req.cmd === "act") {
        return {
          id: req.id,
          ok: true,
          ref: req.ref,
          op: req.op,
          action: "AXPress",
          role: "AXButton",
          label: "Save",
          app: "TextEdit",
          background: true,
        };
      }
      if (req.cmd === "input") {
        return {
          id: req.id,
          ok: true,
          inputKind: req.inputKind,
          held: req.inputKind === "mouse_down",
        };
      }
      return { id: req.id, ok: true };
    };

    const shot = await rig.callAsLead({ action: "screenshot", app: "TextEdit", maxWidth: 1280 });
    expect(shot.error).toBeUndefined();
    expect(shot.result?.jpegB64).toBe(Buffer.from("fake-jpeg").toString("base64"));
    expect(shot.result?.coordinateSpace).toBe("logical_points");
    const mcp = toolResult(shot);
    expect(mcp.isError).toBe(false);
    expect(mcp.content[0]).toEqual({
      type: "image",
      data: Buffer.from("fake-jpeg").toString("base64"),
      mimeType: "image/jpeg",
    });

    // 2. Accessibility tree keeps password field redacted with no ref.
    const tree = await rig.callAsLead({ action: "screen_tree", app: "TextEdit", interactiveOnly: true });
    expect(tree.error).toBeUndefined();
    expect(tree.result?.snapshotId).toBe("s1");
    const children = (tree.result?.tree as { children: Record<string, unknown>[] }).children;
    expect(children[1]).toEqual({ role: "AXSecureTextField", secure: true, redacted: true });

    // 3. Headless act succeeds without taking focus (`background: true`).
    const acted = await rig.callAsLead({ action: "screen_act", ref: "s1:e1", act: "press" });
    expect(acted.error).toBeUndefined();
    expect(acted.result?.background).toBe(true);
    expect(acted.result?.label).toBe("Save");

    // 4. Pointer fallback sets inputMode: "pointer_keys" in live status (naming the app, never coordinates) and holds indicator until Stop!
    const down = await rig.callAsLead({ action: "screen_input", inputKind: "mouse_down", x: 100, y: 200 });
    expect(down.error).toBeUndefined();
    expect(down.result?.held).toBe(true);
    const pointerStatus = activeStates.find((s) => s?.inputMode === "pointer_keys");
    expect(pointerStatus?.summary).toBe("Hold mouse button in TextEdit");
    expect(pointerStatus?.summary).not.toContain("100");

    // Wait for hub pc_status to reflect held pointer & keys while idle between calls.
    await waitFor(() => personalComputerLinkArea(rig.hub).liveState(aliceMac.computerId).active?.inputMode === "pointer_keys");
    expect(personalComputerLinkArea(rig.hub).liveState(aliceMac.computerId).active?.summary).toBe(
      "Holding pointer or key in TextEdit",
    );

    // Stop releases the held mouse button and clears the active indicator.
    const stopped = await rig.callTool<{ stopped: boolean }>(
      caller("operate", true, ALICE),
      "personal_computer_stop",
      { computerId: aliceMac.computerId },
    );
    expect(stopped.stopped).toBe(true);
    expect(transport.releaseCalls).toEqual([false]);
    await waitFor(() => personalComputerLinkArea(rig.hub).liveState(aliceMac.computerId).active === undefined);

    // No local activity.jsonl is written on the computer (Activity lives in workspace chat only).
    expect(existsSync(join(aliceMac.dataDir, "activity.jsonl"))).toBe(false);

    // Bot Activity log recorded start + end lines for each screen action (with coordinates kept in workspace Activity, never in the banner).
    const activity = events(rig.hub)
      .page(0)
      .events.filter((e) => e.type === "chat.activity" && e.projectId === BOT.projectId);
    expect(activity.length).toBeGreaterThanOrEqual(8);
    expect(JSON.stringify(activity)).toContain("mouse_down (100, 200)");
    expect(JSON.stringify(activity)).not.toContain("hello world");
  });

  test("enforces owner-only, Linux-refusal, missing-permission walkthrough, secure-field & lock-screen blocks, and Stop during in-flight action", async () => {
    const rig = setupRig();
    const aliceMac = await rig.enableComputer(ALICE, "Alice Mac", "macos");
    const aliceLinux = await rig.enableComputer(ALICE, "Alice Linux", "linux");
    const transport = new StubMacTransport();
    const { permissionPrompts } = await rig.connectComputer(aliceMac, transport);
    await rig.connectComputer(aliceLinux);

    // 1. Bob (teammate) cannot take a screenshot or act on Alice's Mac.
    const bobMsg = chat(rig.hub).add(BOT, { author: "human", person: BOB, text: "See Alice screen", delivery: "turn" }).message;
    answering(rig.hub, BOT, bobMsg);
    const bobShot = await rig.callAsLead({ action: "screenshot", computer: aliceMac.computerId });
    expect(bobShot.error).toEqual({ code: "forbidden", message: PC_REFUSE.notOwner });

    // 2. Switch to Alice's turn: Linux computer refuses screen actions cleanly without touching transport.
    const aliceMsg = chat(rig.hub).add(BOT, { author: "human", person: ALICE, text: "Check screen", delivery: "turn" }).message;
    answering(rig.hub, BOT, aliceMsg);
    const linuxShot = await rig.callAsLead({ action: "screenshot", computer: aliceLinux.computerId });
    expect(linuxShot.error).toEqual({ code: "invalid", message: PC_REFUSE.macOnlyScreen });

    // 3. Missing Screen Recording permission returns plain sentence AND notifies desktop app to show walkthrough.
    transport.handler = (req) => ({
      id: req.id,
      ok: false,
      code: "missing_permission",
      missing: ["screen_recording"],
      error: "Screen Recording permission missing",
    });
    const missingPerm = await rig.callAsLead({ action: "screenshot", computer: aliceMac.computerId });
    expect(missingPerm.error?.code).toBe("failed");
    expect(missingPerm.error?.message).toContain("Screen Recording");
    expect(missingPerm.error?.message).toContain("Alice Mac");
    expect(permissionPrompts).toEqual([
      { missing: ["screen_recording"], botTitle: "Studio Bot", action: "screenshot" },
    ]);

    // 4. Secure field & screen lock refusals return forbidden with plain sentence.
    transport.handler = (req) => ({
      id: req.id,
      ok: false,
      code: "secure_field",
      error: PC_REFUSE.secureField,
    });
    const secureRes = await rig.callAsLead({ action: "screen_act", computer: aliceMac.computerId, ref: "s1:e9", act: "type", text: "nope" });
    expect(secureRes.error).toEqual({ code: "forbidden", message: PC_REFUSE.secureField });

    transport.handler = (req) => ({
      id: req.id,
      ok: false,
      code: "screen_locked",
      error: PC_REFUSE.screenLocked,
    });
    const lockedRes = await rig.callAsLead({ action: "screenshot", computer: aliceMac.computerId });
    expect(lockedRes.error).toEqual({ code: "forbidden", message: PC_REFUSE.screenLocked });

    // 5. Stop during an in-flight screen_input terminates it, releases held keys/buttons, and returns stoppedByPerson.
    let resolveBlocked!: (res: MacScreenHelperResponse) => void;
    transport.handler = () =>
      new Promise<MacScreenHelperResponse>((resolve) => {
        resolveBlocked = resolve;
      });
    const inFlight = rig.callAsLead({
      action: "screen_input",
      computer: aliceMac.computerId,
      inputKind: "drag",
      x: 10,
      y: 10,
      toX: 400,
      toY: 400,
    });
    await waitFor(() => transport.requests.at(-1)?.cmd === "input");

    await rig.callTool(caller("operate", true, ALICE), "personal_computer_stop", { computerId: aliceMac.computerId });
    // Even if the helper finishes late, the lead sees stoppedByPerson and no late output leaks.
    resolveBlocked({ id: transport.requests.at(-1)!.id, ok: true, inputKind: "drag" });
    const stoppedRes = await inFlight;
    expect(stoppedRes.error).toBeUndefined();
    expect(stoppedRes.result?.stoppedByPerson).toBe(true);
    expect(stoppedRes.result?.notice).toBe(PC_REFUSE.stoppedByPerson);
    expect(transport.releaseCalls.at(-1)).toBe(true);

    // 6. Commands never touch the Mac screen transport.
    const prevReqs = transport.requests.length;
    const cmdRes = await rig.callAsLead({ action: "run", computer: aliceMac.computerId, command: "echo ok" });
    expect(cmdRes.error).toBeUndefined();
    expect(cmdRes.result?.stdout).toContain("ok");
    expect(transport.requests.length).toBe(prevReqs);
  });

  test("shutdown never dispatches a queued click behind a slow tree read (M3) and lead stop reports stoppedByLead instead of stoppedByPerson (M9)", async () => {
    const rig = setupRig();
    const aliceMac = await rig.enableComputer(ALICE, "Alice Mac", "macos");
    const transport = new StubMacTransport();
    const { client } = await rig.connectComputer(aliceMac, transport);

    const aliceMsg = chat(rig.hub).add(BOT, {
      author: "human",
      person: ALICE,
      text: "Inspect and stop if slow",
      delivery: "turn",
    }).message;
    answering(rig.hub, BOT, aliceMsg);

    // Part A (M9): Lead calls `action: "stop"` while a screen call is in flight -> stoppedByLead, NOT stoppedByPerson.
    transport.handler = () => new Promise<MacScreenHelperResponse>(() => {});
    const slowTree = rig.callAsLead({ action: "screen_tree", computer: aliceMac.computerId, app: "TextEdit" });
    await waitFor(() => transport.requests.at(-1)?.cmd === "tree");

    const leadStop = await rig.callAsLead({ action: "stop", computer: aliceMac.computerId });
    expect(leadStop.error).toBeUndefined();
    expect(leadStop.result?.stopped).toBe(true);

    const treeRes = await slowTree;
    expect(treeRes.error).toBeUndefined();
    expect(treeRes.result?.stoppedByLead).toBe(true);
    expect(treeRes.result?.stoppedByPerson).toBeUndefined();
    expect(treeRes.result?.notice).toBe(PC_REFUSE.stoppedByLead);

    const activityAfterLeadStop = events(rig.hub)
      .page(0)
      .events.filter((e) => e.type === "chat.activity" && e.projectId === BOT.projectId);
    expect(JSON.stringify(activityAfterLeadStop)).toContain("stopped by lead");
    expect(JSON.stringify(activityAfterLeadStop)).not.toContain("stopped by person");

    // Part B (M3): Queued click behind a slow tree read must never dispatch during shutdown / switch-off.
    const sentCmds: string[] = [];
    transport.handler = (req) => {
      sentCmds.push(req.cmd);
      if (req.cmd === "tree") return new Promise<MacScreenHelperResponse>(() => {});
      return { id: req.id, ok: true };
    };
    const blockedTree = rig.callAsLead({ action: "screen_tree", computer: aliceMac.computerId, app: "TextEdit" });
    await waitFor(() => sentCmds.length === 1);
    const queuedClick = rig.callAsLead({
      action: "screen_input",
      computer: aliceMac.computerId,
      inputKind: "click",
      x: 12,
      y: 14,
    });
    await waitFor(() => personalComputerLinkArea(rig.hub).liveState(aliceMac.computerId).active !== undefined);
    await Bun.sleep(30);

    await client.shutdown(false);
    await Promise.allSettled([blockedTree, queuedClick]);
    expect(sentCmds).toEqual(["tree"]);
  });
});
