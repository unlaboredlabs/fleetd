// Security tests for macOS personal computer screen and app control:
// 1. Every screen action (screenshot, screen_tree, screen_act, screen_input) sits behind the same
//    owner/turn check as commands, with zero transport requests on refusal and mid-flight withholding
//    when a teammate steers or the switch goes off.
// 2. Activity and banner summaries never record typed text, chosen options, bare/shift/option
//    character keys, or unrecognized key strings — only where and raw character count — and failed
//    writes never leak helper error echoes into Activity or unscrubbed lead errors.
// 3. Native macOS helper source enforces fleetd self-protection, whole-screen redaction, fail-closed
//    window hit-testing, off-main-thread signal release of held inputs, and scrubbed helper errors.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Registry } from "../src/hub/api/registry.ts";
import { chat } from "../src/hub/chat/index.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { leadCalls, type LeadCall } from "../src/hub/lead_calls/index.ts";
import { bindInput } from "../src/hub/leads/inputs.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { removeFromWorkspace } from "../src/hub/people/leave.ts";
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
  pcCharCountLabel,
  pcSafeKeyForLog,
  pcScreenInputBannerSummary,
  pcScrubSensitiveError,
  type PersonalComputerPlatform,
} from "../src/shared/personal_computer.ts";
import { caller, testHub } from "./hub-helpers.ts";
import { answering, nodeTurn } from "./lead-input.ts";

const BOT: ProjectRef = { machineId: "devbox", projectId: "studio" };
const THREAD = { machineId: BOT.machineId, threadId: "th-lead-screen-sec" };
const ALICE: PersonRef = { personId: "p_alice_sec", name: "Alice" };
const BOB: PersonRef = { personId: "p_bob_sec", name: "Bob" };

const SCREEN_CALLS: Record<string, unknown>[] = [
  { action: "screenshot" },
  { action: "screen_tree", app: "TextEdit" },
  { action: "screen_act", ref: "s1:e1", act: "press" },
  { action: "screen_input", inputKind: "key", key: "cmd+a" },
];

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
  handler: (req: MacScreenHelperRequest) => Promise<MacScreenHelperResponse> | MacScreenHelperResponse = (req) => ({
    id: req.id,
    ok: true,
  });

  async send(req: MacScreenHelperRequest): Promise<MacScreenHelperResponse> {
    this.requests.push(req);
    return await this.handler(req);
  }

  async releaseAndReset(inFlight: boolean): Promise<{ releasedButtons: number; releasedKeys: number }> {
    this.releaseCalls.push(inFlight);
    return { releasedButtons: 0, releasedKeys: 0 };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function setupRig() {
  const th = testHub(Date.now());
  const { hub } = th;
  const tools = new Registry();
  const root = mkdtempSync(join(tmpdir(), "fleetd-pc-mac-sec-test-"));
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
    const macScreen = transport
      ? new MacScreenController({
          platform: comp.platform,
          computerName: comp.name,
          transport,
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
      },
    );
    cleanups.push(async () => {
      await client.shutdown(false);
    });
    client.start();
    await waitFor(() => personalComputerLinkArea(hub).isOnline(comp.computerId));
    return { client };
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

  const activityEntries = () =>
    events(hub)
      .page(0)
      .events.filter((e) => e.type === "chat.activity" && e.projectId === BOT.projectId)
      .map((e) => {
        const data = (e.data ?? {}) as { label?: string; detail?: string };
        return { label: data.label ?? "", detail: data.detail ?? "", summary: e.summary ?? "" };
      });

  return { hub, callTool, enableComputer, connectComputer, callAsLead, activityEntries };
}

describe("every screen action behind the same owner check", () => {
  test("each refused turn or caller reaches no screen program, for all four actions", async () => {
    const rig = setupRig();
    const { hub } = rig;
    const mac = await rig.enableComputer(ALICE, "Alice Mac", "macos");
    const transport = new StubMacTransport();
    await rig.connectComputer(mac, transport);
    const all = async (_label: string, threadId: string | null = THREAD.threadId) => {
      for (const call of SCREEN_CALLS) {
        const res = await rig.callAsLead({ ...call, computer: mac.computerId }, threadId);
        expect(res.result).toBeUndefined();
        expect(res.error?.code).toBe("forbidden");
      }
      expect(transport.requests.length).toBe(0);
    };
    const aliceMsg = chat(hub).add(BOT, { author: "human", person: ALICE, text: "look", delivery: "turn" }).message;
    const bobMsg = chat(hub).add(BOT, { author: "human", person: BOB, text: "look at hers", delivery: "turn" }).message;

    answering(hub, BOT, bobMsg);
    await all("teammate's turn");

    answering(hub, BOT, aliceMsg);
    hub.db.conn
      .query("INSERT INTO tasks (machine_id, project_id, workstream_id, state, thread_id, data) VALUES (?1, ?2, 'W1', 'running', 'th-worker-1', ?3)")
      .run(BOT.machineId, BOT.projectId, JSON.stringify({ taskId: "T1", projectRef: BOT }));
    await all("agent", "th-worker-1");
    await all("no session", null);

    const wake = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, wake, { kind: "wake", personId: ALICE.personId });
    nodeTurn(hub, THREAD, [wake]);
    await all("timed wake");

    const unknown = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, unknown, { kind: "unknown" });
    nodeTurn(hub, THREAD, [unknown]);
    await all("unknown turn");

    const botMsg = chat(hub).add(BOT, { author: "agent", text: "from another bot", delivery: "turn" }).message;
    answering(hub, BOT, botMsg);
    await all("another bot");

    answering(hub, BOT, aliceMsg, bobMsg);
    await all("two people");

    // Alice's own turn works, so the refusals above are the check and not a broken rig.
    answering(hub, BOT, aliceMsg);
    transport.handler = (req) => ({ id: req.id, ok: true, apps: [] });
    const ok = await rig.callAsLead({ action: "screen_tree", computer: mac.computerId });
    expect(ok.error).toBeUndefined();
    expect(transport.requests.length).toBe(1);
    transport.requests.length = 0;

    // Switch off: Alice's own turn is refused at once.
    await rig.callTool(caller("operate", true, ALICE), "personal_computer_disable", { computerId: mac.computerId });
    await all("switch off");

    // A removed person.
    const mac2 = await rig.enableComputer(BOB, "Bob Mac", "macos");
    const t2 = new StubMacTransport();
    await rig.connectComputer(mac2, t2);
    await removeFromWorkspace(hub, BOB.personId);
    answering(hub, BOT, bobMsg);
    for (const call of SCREEN_CALLS) {
      const res = await rig.callAsLead({ ...call, computer: mac2.computerId });
      expect(res.error?.code).toBe("forbidden");
    }
    expect(t2.requests.length).toBe(0);
  });

  test("a screenshot in flight is withheld when a teammate steers, and when the switch goes off", async () => {
    const rig = setupRig();
    const { hub } = rig;
    const mac = await rig.enableComputer(ALICE, "Alice Mac", "macos");
    const transport = new StubMacTransport();
    await rig.connectComputer(mac, transport);
    const aliceMsg = chat(hub).add(BOT, { author: "human", person: ALICE, text: "look", delivery: "turn" }).message;
    const bobMsg = chat(hub).add(BOT, { author: "human", person: BOB, text: "me too", delivery: "turn" }).message;
    for (const how of ["steer", "off"] as const) {
      answering(hub, BOT, aliceMsg);
      let release!: (res: MacScreenHelperResponse) => void;
      transport.handler = () => new Promise<MacScreenHelperResponse>((resolve) => (release = resolve));
      const before = transport.requests.length;
      const flight = rig.callAsLead({ action: "screenshot", computer: mac.computerId });
      await waitFor(() => transport.requests.length === before + 1);
      if (how === "steer") answering(hub, BOT, aliceMsg, bobMsg);
      else await rig.callTool(caller("operate", true, ALICE), "personal_computer_disable", { computerId: mac.computerId });
      release({ id: transport.requests.at(-1)!.id, ok: true, jpegB64: "U0VDUkVU", width: 10, height: 10 });
      const res = await flight;
      expect(JSON.stringify(res)).not.toContain("U0VDUkVU");
      expect(res.error?.code).toBe("forbidden");
    }
  });
});

describe("Activity and banner redaction for Mac screen writes", () => {
  test("pcSafeKeyForLog allows named keys and cmd/ctrl shortcuts, hides plain/shift/option chars and unknown strings", () => {
    expect(pcCharCountLabel(0)).toBe("0 characters");
    expect(pcCharCountLabel(1)).toBe("1 character");
    expect(pcCharCountLabel(12)).toBe("12 characters");

    for (const safe of [
      "Return",
      "Enter",
      "Tab",
      "space",
      "Escape",
      "Backspace",
      "Delete",
      "ForwardDelete",
      "Home",
      "End",
      "PageUp",
      "PageDown",
      "Left",
      "ArrowRight",
      "Up",
      "Down",
      "F1",
      "F12",
      "cmd",
      "shift+tab",
      "cmd+s",
      "ctrl+c",
      "cmd+shift+p",
      "ctrl+alt+Delete",
    ]) {
      expect(pcSafeKeyForLog(safe)).toEqual({ safe: true, display: safe });
    }

    expect(pcSafeKeyForLog("a")).toEqual({ safe: false, chars: 1 });
    expect(pcSafeKeyForLog("A")).toEqual({ safe: false, chars: 1 });
    expect(pcSafeKeyForLog("7")).toEqual({ safe: false, chars: 1 });
    expect(pcSafeKeyForLog(" ")).toEqual({ safe: false, chars: 1 });
    expect(pcSafeKeyForLog("shift+a")).toEqual({ safe: false, chars: 1 });
    expect(pcSafeKeyForLog("option+e")).toEqual({ safe: false, chars: 1 });
    expect(pcSafeKeyForLog("alt+3")).toEqual({ safe: false, chars: 1 });
    expect(pcSafeKeyForLog("option+shift+3")).toEqual({ safe: false, chars: 1 });
    expect(pcSafeKeyForLog("hunter2")).toEqual({ safe: false, chars: 7 });
    expect(pcSafeKeyForLog("shift+hunter2")).toEqual({ safe: false, chars: 13 });
    expect(pcSafeKeyForLog("")).toEqual({ safe: false, chars: 0 });
    expect(pcSafeKeyForLog("cmd+")).toEqual({ safe: false, chars: 4 });

    expect(pcScreenInputBannerSummary("key", { app: "Notes", key: "cmd+s" })).toBe("Press cmd+s in Notes");
    expect(pcScreenInputBannerSummary("key", { app: "Notes", key: "Return" })).toBe("Press Return in Notes");
    expect(pcScreenInputBannerSummary("key", { app: "Notes", key: "a" })).toBe("Press key in Notes");
    expect(pcScreenInputBannerSummary("key", { app: "Notes", key: "option+e" })).toBe("Press key in Notes");
    expect(pcScreenInputBannerSummary("key", { app: "Notes", key: "hunter2" })).toBe("Press key in Notes");
    expect(pcScreenInputBannerSummary("key_down", { app: "Notes", key: "shift" })).toBe("Hold shift in Notes");
    expect(pcScreenInputBannerSummary("key_down", { app: "Notes", key: "p" })).toBe("Hold key in Notes");
    expect(pcScreenInputBannerSummary("key_up", { app: "Notes", key: "cmd" })).toBe("Release cmd in Notes");
    expect(pcScreenInputBannerSummary("key_up", { app: "Notes", key: "p" })).toBe("Release key in Notes");

    expect(pcScrubSensitiveError('Unrecognized key "hunter2".', "hunter2")).toBe(
      'Unrecognized key "(7 characters)".',
    );
    expect(pcScrubSensitiveError('Unrecognized key "a".', "a")).toBe('Unrecognized key "(1 character)".');
    expect(pcScrubSensitiveError("Target app is not frontmost.", "a")).toBe("Target app is not frontmost.");
  });

  test("Activity never records typed text, chosen options, or character keys — including on failure", async () => {
    const rig = setupRig();
    const { hub } = rig;
    const mac = await rig.enableComputer(ALICE, "Alice Mac", "macos");
    const transport = new StubMacTransport();
    await rig.connectComputer(mac, transport);

    const aliceMsg = chat(hub).add(BOT, { author: "human", person: ALICE, text: "fill form", delivery: "turn" }).message;
    answering(hub, BOT, aliceMsg);

    transport.handler = (req) => {
      if (req.cmd === "act") {
        return { id: req.id, ok: true, ref: req.ref, op: req.op, app: "Notes", background: true };
      }
      if (req.cmd === "input") {
        return { id: req.id, ok: true, inputKind: req.inputKind, held: false };
      }
      return { id: req.id, ok: true };
    };

    // 1. screen_act type (non-empty and empty) + choose
    await rig.callAsLead({ action: "screen_act", ref: "s1:e2", act: "type", text: "super-secret-pw" });
    await rig.callAsLead({ action: "screen_act", ref: "s1:e2", act: "type", text: "" });
    await rig.callAsLead({ action: "screen_act", ref: "s1:e3", act: "choose", option: "Hidden Vault Tier" });

    // 2. screen_input type (targeted and untargeted)
    await rig.callAsLead({ action: "screen_input", inputKind: "type", app: "Notes", text: "my-pin-9999" });
    await rig.callAsLead({ action: "screen_input", inputKind: "type", text: "x" });

    // 3. screen_input keys: safe names/shortcuts stay, single chars / shift+char / option+char / unknown are hidden
    await rig.callAsLead({ action: "screen_input", inputKind: "key", app: "Notes", key: "Return" });
    await rig.callAsLead({ action: "screen_input", inputKind: "key", app: "Notes", key: "cmd+s" });
    await rig.callAsLead({ action: "screen_input", inputKind: "key", app: "Notes", key: "a" });
    await rig.callAsLead({ action: "screen_input", inputKind: "key", app: "Notes", key: "shift+a" });
    await rig.callAsLead({ action: "screen_input", inputKind: "key", app: "Notes", key: "option+e" });
    await rig.callAsLead({ action: "screen_input", inputKind: "key", app: "Notes", key: "option+shift+3" });
    await rig.callAsLead({ action: "screen_input", inputKind: "key", app: "Notes", key: "hunter2" });

    // 4. Failed sensitive writes log only "failed" in Activity and scrub echoed values from lead errors.
    transport.handler = (req) => {
      if (req.cmd === "act" && req.op === "choose") {
        return { id: req.id, ok: false, code: "not_found", error: 'No option matching "SecretChoice" was found.' };
      }
      if (req.cmd === "input" && req.inputKind === "key" && req.key === "badpass9") {
        return { id: req.id, ok: false, code: "invalid", error: 'Unrecognized key "badpass9".' };
      }
      return { id: req.id, ok: false, code: "ax_action_failed", error: "Button is disabled." };
    };

    const failChoose = await rig.callAsLead({
      action: "screen_act",
      ref: "s1:e4",
      act: "choose",
      option: "SecretChoice",
    });
    expect(failChoose.error?.message).toBe('No option matching "(12 characters)" was found.');

    const failKey = await rig.callAsLead({
      action: "screen_input",
      inputKind: "key",
      app: "Notes",
      key: "badpass9",
    });
    expect(failKey.error?.message).toBe('Unrecognized key "(8 characters)".');

    // 5. Non-write failures keep `failed: <message>` in Activity.
    const failPress = await rig.callAsLead({
      action: "screen_act",
      ref: "s1:e5",
      act: "press",
    });
    expect(failPress.error?.message).toBe("Button is disabled.");

    const entries = rig.activityEntries();
    const details = entries.map((e) => e.detail);
    expect(details).toContain("app action: type s1:e2: 15 characters");
    expect(details).toContain("app action: type s1:e2: 0 characters");
    expect(details).toContain("app action: choose s1:e3: 17 characters");
    expect(details).toContain("pointer & keys: type in Notes: 11 characters");
    expect(details).toContain("pointer & keys: type: 1 character");
    expect(details).toContain("pointer & keys: key Return in Notes");
    expect(details).toContain("pointer & keys: key cmd+s in Notes");
    expect(details).toContain("pointer & keys: key in Notes: 1 character");
    expect(details).toContain("pointer & keys: key in Notes: 7 characters");

    // Failed sensitive writes must log bare `failed` status without the helper message; press keeps `failed: ...`.
    const chooseFailEntries = entries.filter((e) => e.detail === "app action: choose s1:e4: 12 characters");
    expect(chooseFailEntries.map((e) => e.label)).toEqual([
      "Personal computer (Alice Mac) · started",
      "Personal computer (Alice Mac) · failed",
    ]);
    const keyFailEntries = entries.filter((e) => e.detail === "pointer & keys: key in Notes: 8 characters");
    expect(keyFailEntries.map((e) => e.label)).toEqual([
      "Personal computer (Alice Mac) · started",
      "Personal computer (Alice Mac) · failed",
    ]);
    const pressFailEntries = entries.filter((e) => e.detail === "app action: press s1:e5");
    expect(pressFailEntries.map((e) => e.label)).toEqual([
      "Personal computer (Alice Mac) · started",
      "Personal computer (Alice Mac) · failed: Button is disabled.",
    ]);

    // None of the sensitive values may appear anywhere in the Activity log.
    const serialized = JSON.stringify(entries);
    for (const secret of [
      "super-secret-pw",
      "Hidden Vault Tier",
      "my-pin-9999",
      "shift+a",
      "option+e",
      "option+shift+3",
      "hunter2",
      "SecretChoice",
      "badpass9",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });
});

describe("native macOS screen helper security invariants", () => {
  test("macPersonalScreen.m enforces fleetd self-protection, whole-screen redaction, off-main signal release, and scrubbed errors", () => {
    const helperSrc = readFileSync(
      resolve(import.meta.dir, "../../app/desktop/build/macPersonalScreen.m"),
      "utf8",
    );

    // S1: fleetd's own app and helper tree are protected everywhere.
    expect(helperSrc).toContain('@"sh.fleetd.app"');
    expect(helperSrc).toContain('@"sh.fleetd.app."');
    expect(helperSrc).toContain('getenv("FLEETD_SELF_PID")');
    expect(helperSrc).toContain('getenv("FLEETD_SELF_BUNDLE_ID")');
    expect(helperSrc).toContain('"/fleetd.app/"');
    expect(helperSrc).toContain("excludingWindows:excluded");
    expect(helperSrc).toContain("redactProtectedWindowsOnImage");
    expect(helperSrc).toContain("topmostWindowAtPoint(CGPointMake(x, y)");

    // S2: held-input state is mutex-protected and released from an off-main-thread GCD signal source.
    expect(helperSrc).toContain("pthread_mutex_t gHeldLock");
    expect(helperSrc).toContain("DISPATCH_SOURCE_TYPE_SIGNAL");
    expect(helperSrc).toContain("releaseAllHeldInputCounts(NULL, NULL)");
    expect(helperSrc).toContain("_exit(0)");

    // Activity/error privacy: helper errors do not interpolate raw option or unrecognized key text.
    expect(helperSrc).not.toContain('No option matching \\"%@\\"');
    expect(helperSrc).not.toContain('Could not choose \\"%@\\"');
    expect(helperSrc).not.toContain('Unrecognized key \\"%@\\"');
  });
});
