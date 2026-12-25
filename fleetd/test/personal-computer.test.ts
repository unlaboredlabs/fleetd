// Comprehensive tests for "Let bots use this computer" (self-hosted hub, `/personal/link`, turn-owner authorization,
// Stop & switch-off late-result blocking, Activity & local history, secret masking, fetch_file through agent-mcp,
// coexistence without touching machines, and conditional tool/digest visibility).
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handle as handleAgentMcp, type LeadDeps } from "../src/cli/agent_mcp/index.ts";
import { toolsFor, useSnapshot, BUILT_IN } from "../src/cli/agent_mcp/tools.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { automations } from "../src/hub/automations/index.ts";
import { register as registerAutomations } from "../src/hub/automations/tools.ts";
import { chat } from "../src/hub/chat/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { leadCalls, type LeadCall } from "../src/hub/lead_calls/index.ts";
import { registerLeadCalls } from "../src/hub/leads/calls.ts";
import { bindInput, chatInput } from "../src/hub/leads/inputs.ts";
import { LeadRecords, readWorkstream, threadOf } from "../src/hub/leads/records.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { pairCodes } from "../src/hub/pair/codes.ts";
import { removeFromWorkspace } from "../src/hub/people/leave.ts";
import { people } from "../src/hub/people/store.ts";
import {
  forgetPersonPersonalComputers,
  personalComputerDigestLine,
  personalComputerLinkArea,
  personalComputerTurnOwner,
  wirePersonalComputers,
} from "../src/hub/personal_computers/index.ts";
import { hasPersonalComputers } from "../src/hub/personal_computers/store.ts";
import { register as registerPersonalComputers, runtimeHooks, setRuntimeHooks } from "../src/hub/personal_computers/tools.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { HIDDEN, Masker } from "../src/node/mask.ts";
import { agentTools, answerLine, LeadRelay } from "../src/node/lead/channel.ts";
import { isAgentMcpArgv, isSessionToolServer } from "../src/node/lead/peer.ts";
import { PersonalComputerClient } from "../src/personal_computer/client.ts";
import { fetchPersonalFileChunk, readPersonalFile, writePersonalFile } from "../src/personal_computer/exec.ts";
import { generatePersonalComputerKey } from "../src/personal_computer/key.ts";
import {
  PC_FETCH_CHUNK_BYTES,
  PC_OUTPUT_BYTES,
  PC_REFUSE,
  selectPersonalComputer,
  type PersonalComputerPlatform,
} from "../src/shared/personal_computer.ts";
import type { PersonRef, ProjectRef } from "../src/shared/contracts.ts";
import { caller, testHub } from "./hub-helpers.ts";
import { answering, nodeTurn } from "./lead-input.ts";

const BOT: ProjectRef = { machineId: "devbox", projectId: "shop" };
const THREAD = { machineId: BOT.machineId, threadId: "th-lead" };
const ALICE: PersonRef = { personId: "p_alice123", name: "Alice" };
const BOB: PersonRef = { personId: "p_bob45678", name: "Bob" };

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  useSnapshot(BUILT_IN);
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

function setupRig() {
  const th = testHub(Date.now());
  const { hub } = th;
  const tools = new Registry();
  const root = mkdtempSync(join(tmpdir(), "fleetd-pc-test-"));
  registerPersonalComputers(tools);
  wirePersonalComputers(hub);

  // Add Alice (owner) and Bob (member) to the workspace.
  hub.db.conn
    .query("INSERT OR REPLACE INTO people (person_id, name, role, created_ms) VALUES (?1, ?2, 'owner', 1), (?3, ?4, 'member', 2)")
    .run(ALICE.personId, ALICE.name, BOB.personId, BOB.name);

  store(hub).projectsUpsertMany(BOT.machineId, [
    {
      ...BOT,
      title: "Shop Bot",
      workspaceRoot: join(root, "workspace-shop"),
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

  const enableComputer = async (person: PersonRef, name: string, platform: PersonalComputerPlatform = "linux") => {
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
    comp: { computerId: string; name: string; platform: PersonalComputerPlatform; privateKeyB64: string; pubKey: string; homeDir: string; dataDir: string },
  ) => {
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
      { homeDir: comp.homeDir, reconnectBaseMs: 50, reconnectMaxMs: 200 },
    );
    cleanups.push(async () => {
      await client.shutdown(false);
    });
    client.start();
    await waitFor(() => personalComputerLinkArea(hub).isOnline(comp.computerId));
    return client;
  };

  const callAsLead = async (
    args: Record<string, unknown>,
    threadId: string | null = THREAD.threadId,
  ): Promise<{ id: string; result?: Record<string, unknown>; error?: { code: string; message: string } }> =>
    (await leadCalls(hub).answer(BOT.machineId, {
      id: crypto.randomUUID(),
      cwd: join(root, "workspace-shop"),
      ...(threadId !== null ? { threadId } : {}),
      call: { op: "personal_computer", ...args } as LeadCall,
    })) as { id: string; result?: Record<string, unknown>; error?: { code: string; message: string } };

  const setChatTurn = (...messages: ReturnType<typeof chat>["add"] extends (...a: never[]) => infer R ? R extends { message: infer M } ? M[] : never : never) => {
    answering(hub, BOT, ...messages);
  };

  return {
    hub,
    tools,
    callTool,
    root,
    hubUrl,
    enableComputer,
    connectComputer,
    callAsLead,
    setChatTurn,
  };
}

describe("personal computer authorization and refusals", () => {
  test("refuses every unauthorized caller and turn shape with one plain line", async () => {
    const rig = setupRig();
    const { hub, enableComputer, connectComputer, callAsLead } = rig;
    const alicePc = await enableComputer(ALICE, "Alice Laptop");
    await connectComputer(alicePc);

    // 1. Worker / agent task caller is refused even during Alice's active turn (both at lead_calls gate and personalComputerTurnOwner).
    const aliceMsg = chat(hub).add(BOT, { author: "human", person: ALICE, text: "Check my files", delivery: "turn" }).message;
    answering(hub, BOT, aliceMsg);
    hub.db.conn
      .query("INSERT INTO tasks (machine_id, project_id, workstream_id, state, thread_id, data) VALUES (?1, ?2, 'W1', 'running', 'th-worker-1', ?3)")
      .run(BOT.machineId, BOT.projectId, JSON.stringify({ taskId: "T1", projectRef: BOT }));
    const workerRes = await callAsLead({ action: "list" }, "th-worker-1");
    expect(workerRes.error).toMatchObject({ code: "forbidden", message: expect.stringContaining("lead") });
    expect(
      personalComputerTurnOwner(hub, {
        projectRef: BOT,
        machineId: BOT.machineId,
        agent: { kind: "task", taskId: "T1", workstreamId: "W1" },
      } as never),
    ).toEqual({ ok: false, code: "forbidden", message: PC_REFUSE.notLead });

    // 2. Non-session / person caller (no threadId) is refused.
    const personRes = await callAsLead({ action: "list" }, null);
    expect(personRes.error).toMatchObject({ code: "forbidden", message: PC_REFUSE.notLead });
    expect(
      personalComputerTurnOwner(hub, {
        projectRef: BOT,
        machineId: BOT.machineId,
        agent: { kind: "person" },
      } as never),
    ).toEqual({ ok: false, code: "forbidden", message: PC_REFUSE.notLead });

    // 3. No-person / unknown turn is refused.
    const unknownRun = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, unknownRun, { kind: "unknown" });
    nodeTurn(hub, THREAD, [unknownRun]);
    expect((await callAsLead({ action: "list" })).error).toMatchObject({ code: "forbidden", message: PC_REFUSE.noPerson });

    // 4. Another bot's message (`author: "agent"`) is refused.
    const botMsg = chat(hub).add(BOT, { author: "agent", text: "Message from another bot", delivery: "turn" }).message;
    answering(hub, BOT, botMsg);
    expect((await callAsLead({ action: "list" })).error).toMatchObject({ code: "forbidden", message: PC_REFUSE.otherBot });

    // 5. Unnamed human message (no personId) is refused.
    const unnamedMsg = chat(hub).add(BOT, { author: "human", text: "Anonymous request", delivery: "turn" }).message;
    answering(hub, BOT, unnamedMsg);
    expect((await callAsLead({ action: "list" })).error).toMatchObject({ code: "forbidden", message: PC_REFUSE.unnamed });

    // 6. Mixed people in the same turn (Alice + Bob) is refused.
    const bobMsg = chat(hub).add(BOT, { author: "human", person: BOB, text: "Also check mine", delivery: "turn" }).message;
    answering(hub, BOT, aliceMsg, bobMsg);
    expect((await callAsLead({ action: "list" })).error).toMatchObject({ code: "forbidden", message: PC_REFUSE.mixedPeople });

    // 7. Teammate (Bob) cannot use Alice's computer by name or id (and has no computer of his own).
    answering(hub, BOT, bobMsg);
    expect((await callAsLead({ action: "run", command: "echo hi" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.noComputer,
    });
    expect((await callAsLead({ action: "run", computer: "Alice Laptop", command: "echo hi" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.notOwner,
    });
    expect((await callAsLead({ action: "run", computer: alicePc.computerId, command: "echo hi" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.notOwner,
    });

    // 8. Order continuations, automations, webhooks, and background turns NEVER count as the person's turn
    //    (even when startedBy is Alice). Reproduces all five attack vectors from the security review:
    writeFileSync(join(alicePc.homeDir, "secret.txt"), "top-secret-alice");

    // 8a. Teammate (Bob) chat turn -> lead opens an order citing an old message of Alice (`requestedBy`).
    //     Order gets `startedBy: ALICE`, but its `{ kind: "order" }` wake MUST NOT reach Alice's computer!
    answering(hub, BOT, bobMsg);
    const stolenOrder = workstreams(hub).open({
      projectRef: BOT,
      channel: "lead",
      text: "Read Alice's secret file",
      by: "lead",
      requestedBy: aliceMsg.messageId,
      clientRequestId: "ord-stolen-ref",
    }).workstreamId;
    const rStolen = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, rStolen, { kind: "order", workstreamId: stolenOrder });
    nodeTurn(hub, THREAD, [rStolen]);
    expect((await callAsLead({ action: "read_file", path: "~/secret.txt" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.orderTurn,
    });

    // 8b. Teammate (Bob) chat turn -> lead edits the brief of Alice's open order; order stays startedBy Alice,
    //     but its wake MUST NOT reach Alice's computer!
    answering(hub, BOT, aliceMsg);
    const aliceOpenOrder = workstreams(hub).open({
      projectRef: BOT,
      channel: "lead",
      text: "Alice's own order",
      by: "lead",
      clientRequestId: "ord-alice-open",
    }).workstreamId;
    answering(hub, BOT, bobMsg);
    workstreams(hub).briefCreate(BOT, aliceOpenOrder, {
      goal: "Edited during Bob's turn to inspect Alice's laptop",
      why: "Security regression check",
      pointers: [],
      constraints: [],
      doneWhen: ["refused"],
    });
    const rEdited = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, rEdited, { kind: "order", workstreamId: aliceOpenOrder });
    nodeTurn(hub, THREAD, [rEdited]);
    expect((await callAsLead({ action: "run", command: "cat ~/secret.txt" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.orderTurn,
    });

    // 8c. Automation order (even startedBy Alice, e.g. after a bot admin updated its prompt) is refused.
    const aliceAutomationOrder = workstreams(hub).open({
      projectRef: BOT,
      channel: "automation",
      text: "Automation prompt updated by teammate",
      by: "automation",
      startedBy: ALICE,
      clientRequestId: "ord-alice-auto",
    }).workstreamId;
    const rAuto = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, rAuto, { kind: "order", workstreamId: aliceAutomationOrder });
    nodeTurn(hub, THREAD, [rAuto]);
    expect((await callAsLead({ action: "run", command: "cat ~/secret.txt" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.orderTurn,
    });

    // 8d. Webhook-triggered automation order (anyone holding the URL, startedBy Alice) is refused.
    const webhookOrder = workstreams(hub).open({
      projectRef: BOT,
      channel: "automation",
      text: "External webhook payload",
      by: "webhook",
      startedBy: ALICE,
      clientRequestId: "ord-webhook",
    }).workstreamId;
    const rWebhook = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, rWebhook, { kind: "order", workstreamId: webhookOrder });
    nodeTurn(hub, THREAD, [rWebhook]);
    expect((await callAsLead({ action: "run", command: "cat ~/secret.txt" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.orderTurn,
    });

    // 8e. Background turn (`{ kind: "background", continuations: [...] }`, train lines, PR comments, agent results)
    //     and unowned / mixed orders are ALL refused with PC_REFUSE.orderTurn.
    const bobOrder = workstreams(hub).open({
      projectRef: BOT,
      channel: "automation",
      text: "Bob automation task",
      by: "automation",
      startedBy: BOB,
      clientRequestId: "ord-bob",
    }).workstreamId;
    const unownedOrder = workstreams(hub).open({
      projectRef: BOT,
      channel: "api",
      text: "Unowned order",
      by: "api",
      clientRequestId: "ord-none",
    }).workstreamId;
    for (const badInput of [
      { kind: "background" as const, continuations: [aliceOpenOrder] },
      { kind: "background" as const, continuations: [aliceOpenOrder, bobOrder] },
      { kind: "background" as const },
      { kind: "order" as const, workstreamId: bobOrder },
      { kind: "order" as const, workstreamId: unownedOrder },
    ]) {
      const rBad = crypto.randomUUID();
      bindInput(hub, BOT, THREAD, rBad, badInput);
      nodeTurn(hub, THREAD, [rBad]);
      expect((await callAsLead({ action: "list" })).error).toMatchObject({
        code: "forbidden",
        message: PC_REFUSE.orderTurn,
      });
    }

    // 8f. Relayed messages (Share Sheet / Shortcuts) do not count as the person's direct go-ahead.
    for (const relayClient of ["share", "shortcuts"] as const) {
      const relayedMsg = chat(hub).add(BOT, {
        author: "human",
        person: ALICE,
        client: relayClient,
        text: "Relayed request",
        delivery: "turn",
      }).message;
      answering(hub, BOT, relayedMsg);
      expect((await callAsLead({ action: "run", command: "echo nope" })).error).toMatchObject({
        code: "forbidden",
        message: PC_REFUSE.relayed,
      });
    }

    // 8g. Direct `steer` / `wake` attributed to Alice works (and Bob's steer cannot reach Alice's computer).
    const rAliceSteer = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, rAliceSteer, { kind: "steer", personId: ALICE.personId });
    nodeTurn(hub, THREAD, [rAliceSteer]);
    const okSteerRun = await callAsLead({ action: "run", command: "printf steer-ok" });
    expect(okSteerRun.error).toBeUndefined();
    expect(okSteerRun.result).toMatchObject({ stdout: "steer-ok", exitCode: 0 });

    const rBobSteer = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, rBobSteer, { kind: "steer", personId: BOB.personId });
    nodeTurn(hub, THREAD, [rBobSteer]);
    expect((await callAsLead({ action: "run", computer: "Alice Laptop", command: "echo hi" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.notOwner,
    });

    // 8h. A long background command started validly in Alice's chat turn CAN have its result read in a later
    //     order or background turn, while starting anything new or reading other files in that later turn is refused,
    //     and Bob's chat turn / worker tasks still cannot read Alice's handle.
    answering(hub, BOT, aliceMsg);
    const laterStart = await callAsLead({
      action: "run",
      command: "sleep 0.05 && printf later-turn-ok",
      background: true,
      timeoutSec: 15,
    });
    const laterHandle = (laterStart.result as { handle: string }).handle;
    expect(laterHandle).toBeTruthy();

    // Switch to an order continuation turn and read the validly-started run's outcome.
    const rLaterOrder = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, rLaterOrder, { kind: "order", workstreamId: aliceOpenOrder });
    nodeTurn(hub, THREAD, [rLaterOrder]);
    let laterRead: { id: string; result?: Record<string, unknown>; error?: { code: string; message: string } } | undefined;
    const laterDeadline = Date.now() + 4000;
    while (Date.now() < laterDeadline) {
      laterRead = await callAsLead({ action: "result", handle: laterHandle });
      if (laterRead.result && laterRead.result.running === false) break;
      await Bun.sleep(25);
    }
    expect(laterRead?.error).toBeUndefined();
    expect(laterRead?.result).toMatchObject({
      running: false,
      stdout: "later-turn-ok",
      exitCode: 0,
    });
    // Starting a new command or reading another file in that same later turn is still refused!
    expect((await callAsLead({ action: "run", command: "echo new" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.orderTurn,
    });
    expect((await callAsLead({ action: "read_file", path: "~/secret.txt" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.orderTurn,
    });

    // Background turn can also read the validly-started run's result.
    const rLaterBg = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, rLaterBg, { kind: "background", continuations: [aliceOpenOrder] });
    nodeTurn(hub, THREAD, [rLaterBg]);
    const bgLaterRead = await callAsLead({ action: "result", handle: laterHandle });
    expect(bgLaterRead.error).toBeUndefined();
    expect(bgLaterRead.result).toMatchObject({ running: false, stdout: "later-turn-ok", exitCode: 0 });

    // Bob's chat turn, Bob's order, another bot's message, a relayed message, and a worker task cannot read Alice's handle.
    answering(hub, BOT, bobMsg);
    expect((await callAsLead({ action: "result", handle: laterHandle })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.notOwner,
    });
    const rBobOrderRes = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, rBobOrderRes, { kind: "order", workstreamId: bobOrder });
    nodeTurn(hub, THREAD, [rBobOrderRes]);
    expect((await callAsLead({ action: "result", handle: laterHandle })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.notOwner,
    });
    answering(hub, BOT, botMsg);
    expect((await callAsLead({ action: "result", handle: laterHandle })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.otherBot,
    });
    const bobRelayed = chat(hub).add(BOT, {
      author: "human",
      person: BOB,
      client: "share",
      text: "Check result",
      delivery: "turn",
    }).message;
    answering(hub, BOT, bobRelayed);
    expect((await callAsLead({ action: "result", handle: laterHandle })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.relayed,
    });
    expect((await callAsLead({ action: "result", handle: laterHandle }, "th-worker-1")).error).toMatchObject({
      code: "forbidden",
    });

    // 9. Removing a person revokes their computers and refuses their turn.
    const bobPc = await enableComputer(BOB, "Bob Box");
    await connectComputer(bobPc);
    expect(personalComputerLinkArea(hub).isOnline(bobPc.computerId)).toBe(true);
    await removeFromWorkspace(hub, BOB.personId);
    await waitFor(() => !personalComputerLinkArea(hub).isOnline(bobPc.computerId));
    answering(hub, BOT, bobMsg);
    expect((await callAsLead({ action: "list" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.removedPerson,
    });
  });

  test("two people in one bot with interleaved turns only see and use their own computers", async () => {
    const rig = setupRig();
    const { hub, enableComputer, connectComputer, callAsLead } = rig;
    const alicePc = await enableComputer(ALICE, "Alice Mac", "macos");
    const bobPc = await enableComputer(BOB, "Bob Workstation", "linux");
    await connectComputer(alicePc);
    await connectComputer(bobPc);

    writeFileSync(join(alicePc.homeDir, "who.txt"), "alice-home");
    writeFileSync(join(bobPc.homeDir, "who.txt"), "bob-home");

    const aliceMsg1 = chat(hub).add(BOT, { author: "human", person: ALICE, text: "Read my who.txt", delivery: "turn" }).message;
    const bobMsg1 = chat(hub).add(BOT, { author: "human", person: BOB, text: "Read my who.txt", delivery: "turn" }).message;

    // Interleaved turn 1: Alice
    answering(hub, BOT, aliceMsg1);
    const aliceList = await callAsLead({ action: "list" });
    expect(aliceList.result).toMatchObject({
      mineToUseNow: true,
      computers: [{ computerId: alicePc.computerId, name: "Alice Mac", platform: "macos", online: true }],
    });
    expect(await callAsLead({ action: "read_file", path: "~/who.txt" })).toMatchObject({
      result: { content: "alice-home" },
    });
    expect((await callAsLead({ action: "read_file", computer: "Bob Workstation", path: "~/who.txt" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.notOwner,
    });

    // Interleaved turn 2: Bob
    answering(hub, BOT, bobMsg1);
    const bobList = await callAsLead({ action: "list" });
    expect(bobList.result).toMatchObject({
      mineToUseNow: true,
      computers: [{ computerId: bobPc.computerId, name: "Bob Workstation", platform: "linux", online: true }],
    });
    expect(await callAsLead({ action: "read_file", path: "~/who.txt" })).toMatchObject({
      result: { content: "bob-home" },
    });
    expect((await callAsLead({ action: "read_file", computer: "Alice Mac", path: "~/who.txt" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.notOwner,
    });

    // Multiple computers for one person require explicit selection when ambiguous.
    const alicePc2 = await enableComputer(ALICE, "Alice Studio", "macos");
    await connectComputer(alicePc2);
    answering(hub, BOT, aliceMsg1);
    expect((await callAsLead({ action: "run", command: "echo hi" })).error).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("More than one personal computer"),
    });
    expect(await callAsLead({ action: "run", computer: "Alice Studio", command: "printf studio" })).toMatchObject({
      result: { stdout: "studio", exitCode: 0 },
    });
  });
});

describe("personal computer actions, masking, fetch_file, stop, switch-off, and coexistence", () => {
  test("run, read_file, write_file, fetch_file (multi-chunk via agent-mcp), truncation, secret masking, Activity, and local history", async () => {
    const rig = setupRig();
    const { hub, root, enableComputer, connectComputer, callAsLead } = rig;
    const alicePc = await enableComputer(ALICE, "Alice Dev");
    await connectComputer(alicePc);
    const aliceMsg = chat(hub).add(BOT, { author: "human", person: ALICE, text: "Use my computer", delivery: "turn" }).message;
    answering(hub, BOT, aliceMsg);

    // 1. Runs in real $HOME with login shell PATH.
    const pwdRes = await callAsLead({ action: "run", command: 'printf "%s|%s" "$PWD" "$HOME"' });
    expect(pwdRes.result).toMatchObject({
      stdout: `${alicePc.homeDir}|${alicePc.homeDir}`,
      exitCode: 0,
      truncated: false,
    });

    // 1b. Long command started in the background, then its result read later via `result`.
    const bgOkStart = await callAsLead({
      action: "run",
      command: "sleep 0.05 && printf bg-finished",
      background: true,
      timeoutSec: 15,
    });
    const bgOkHandle = (bgOkStart.result as { handle: string }).handle;
    expect(bgOkHandle).toBeTruthy();
    let bgOkRead: { id: string; result?: Record<string, unknown>; error?: { code: string; message: string } } | undefined;
    await waitFor(() => false, 1).catch(() => {});
    const bgDeadline = Date.now() + 4000;
    while (Date.now() < bgDeadline) {
      bgOkRead = await callAsLead({ action: "result", handle: bgOkHandle });
      if (bgOkRead.result && bgOkRead.result.running === false) break;
      await Bun.sleep(25);
    }
    expect(bgOkRead?.error).toBeUndefined();
    expect(bgOkRead?.result).toMatchObject({
      running: false,
      stdout: "bg-finished",
      exitCode: 0,
    });

    // 2. Truncation notice when output exceeds PC_OUTPUT_BYTES (128 KiB).
    const bigRes = await callAsLead({
      action: "run",
      command: `head -c ${PC_OUTPUT_BYTES + 8192} /dev/zero | tr '\\0' 'A'`,
    });
    expect(bigRes.result).toMatchObject({
      truncated: true,
      exitCode: 0,
      notice: expect.stringContaining("truncated"),
    });

    // 3. Known secrets are masked in output, read_file, Activity, AND through node/lead/channel Masker!
    const fakePemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC";
    const fakePem = `-----BEGIN PRIVATE KEY-----\n${fakePemBody}\n-----END PRIVATE KEY-----`;
    const secretRes = await callAsLead({ action: "run", command: `printf "%s" ${JSON.stringify(fakePem)}` });
    expect((secretRes.result as { stdout: string }).stdout).not.toContain(fakePemBody);
    expect((secretRes.result as { stdout: string }).stdout).toContain(HIDDEN);

    // Verify channel.ts also masks bot-specific secret variables in personal_computer replies.
    const botSecret = "super-secret-bot-order-value-99887766";
    const channelMasker = new Masker([["BOT_SECRET", botSecret]]);
    const relay = new LeadRelay();
    relay.attach((frame) => {
      if (frame.t === "lead_call") {
        void leadCalls(hub)
          .answer(BOT.machineId, {
            id: String(frame.id),
            cwd: String(frame.cwd),
            threadId: typeof frame.threadId === "string" ? frame.threadId : undefined,
            call: frame.call as LeadCall,
          })
          .then((ans) => relay.resolve(ans));
      }
    }, []);
    writeFileSync(join(alicePc.homeDir, "secret-note.txt"), `bot=${botSecret}\n`);
    const channelReply = await answerLine(
      JSON.stringify({
        t: "lead_call",
        id: "c1",
        cwd: join(root, "workspace-shop"),
        threadId: THREAD.threadId,
        call: { op: "personal_computer", action: "read_file", path: "~/secret-note.txt" },
      }),
      { box: THREAD.threadId, toolServer: true },
      {
        relay,
        identify: () => ({ kind: "session", session: THREAD.threadId, toolServer: true }),
        maskFor: () => channelMasker,
        personalComputer: () => true,
      },
    );
    expect(JSON.stringify(channelReply)).not.toContain(botSecret);
    expect(JSON.stringify(channelReply)).toContain("***BOT_SECRET***");

    // 4. write_file + read_file (with offset/limit truncation notice) + binary detection.
    const writeRes = await callAsLead({ action: "write_file", path: "notes/hello.txt", content: "hello world" });
    expect(writeRes.result).toMatchObject({ bytesWritten: 11 });
    await callAsLead({ action: "write_file", path: "notes/hello.txt", content: "!\n", append: true });
    const readPart = await callAsLead({ action: "read_file", path: "~/notes/hello.txt", offset: 0, limit: 5 });
    expect(readPart.result).toMatchObject({
      content: "hello",
      bytesRead: 5,
      totalBytes: 13,
      truncated: true,
      nextOffset: 5,
      notice: expect.stringContaining("offset"),
    });

    // Binary file rejected by read_file with fetch_file guidance.
    const binSize = PC_FETCH_CHUNK_BYTES + 17_321;
    const binBuf = Buffer.alloc(binSize);
    for (let i = 0; i < binSize; i++) binBuf[i] = (i * 73) & 0xff;
    binBuf[0] = 0x89;
    binBuf[1] = 0x50;
    binBuf[2] = 0x4e;
    binBuf[3] = 0x47;
    binBuf[4] = 0x00;
    writeFileSync(join(alicePc.homeDir, "shot.png"), binBuf);

    const binRead = await callAsLead({ action: "read_file", path: "~/shot.png" });
    expect(binRead.error?.message).toContain("fetch_file");

    // 5. fetch_file end-to-end through agent-mcp (`savePersonalFile`) multi-chunk assembly + SHA-256 verification.
    const leadTmp = join(root, "lead-tmp");
    mkdirSync(leadTmp, { recursive: true });
    useSnapshot({ ...BUILT_IN, tools: [...BUILT_IN.tools] });
    // Enable personal_computer tool in snapshot just like agentTools(..., true) does.
    const enabledTools = agentTools("", undefined, undefined, true) as { snapshot: typeof BUILT_IN };
    useSnapshot(enabledTools.snapshot);

    const deps: LeadDeps = {
      pwd: join(root, "workspace-shop"),
      sock: "/nowhere.sock",
      thread: THREAD.threadId,
      cwd: join(root, "workspace-shop"),
      tmp: leadTmp,
      send: async (_sock, frame) => {
        const ans = await leadCalls(hub).answer(BOT.machineId, {
          id: String(frame.id),
          cwd: String(frame.cwd),
          threadId: THREAD.threadId,
          call: frame.call as LeadCall,
        });
        return { t: "lead_result", ...ans };
      },
    };
    const mcpReply = (await handleAgentMcp(
      "lead",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "personal_computer", arguments: { action: "fetch_file", path: "~/shot.png" } },
      },
      deps,
    )) as { result: { content: { text: string }[]; isError: boolean } };
    expect(mcpReply.result.isError).toBe(false);
    const savedMatch = /to (\S+):/.exec(mcpReply.result.content[0]!.text);
    expect(savedMatch).not.toBeNull();
    const savedPath = savedMatch![1]!;
    expect(statSync(savedPath).size).toBe(binSize);
    expect(Buffer.compare(readFileSync(savedPath), binBuf)).toBe(0);

    // 6. Bot Activity recorded every use and no local activity.jsonl is kept on the computer.
    const activityEvents = events(hub)
      .page(0)
      .events.filter((e) => e.type === "chat.activity" && e.projectId === BOT.projectId);
    expect(activityEvents.length).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(activityEvents)).not.toContain(fakePemBody);
    expect(existsSync(join(alicePc.dataDir, "activity.jsonl"))).toBe(false);
  });

  test("Stop tells the lead the person stopped it (not failed) and switch-off drops late results", async () => {
    const rig = setupRig();
    const { hub, tools, callTool, enableComputer, connectComputer, callAsLead } = rig;
    const alicePc = await enableComputer(ALICE, "Alice Laptop");
    await connectComputer(alicePc);
    const aliceMsg = chat(hub).add(BOT, { author: "human", person: ALICE, text: "Run long job", delivery: "turn" }).message;
    answering(hub, BOT, aliceMsg);

    // A. Stop during a foreground command -> lead told stoppedByPerson: true (NOT an error/failure).
    const fgPending = callAsLead({ action: "run", command: "sleep 30; echo LATE_OUTPUT", timeoutSec: 30 });
    await waitFor(() => personalComputerLinkArea(hub).liveState(alicePc.computerId).active !== undefined);
    const stopRes = await callTool<{ ok: boolean; stopped: boolean }>(
      caller("operate", true, ALICE),
      "personal_computer_stop",
      { computerId: alicePc.computerId },
    );
    expect(stopRes).toEqual({ ok: true, stopped: true });
    const fgDone = await fgPending;
    expect(fgDone.error).toBeUndefined();
    expect(fgDone.result).toMatchObject({
      stoppedByPerson: true,
      notice: PC_REFUSE.stoppedByPerson,
    });
    expect(fgDone.result?.stdout).toBeUndefined();
    expect(fgDone.result?.stderr).toBeUndefined();
    expect(JSON.stringify(fgDone.result)).not.toContain("LATE_OUTPUT");

    // Teammate (Bob) cannot stop or disable Alice's computer via app MCP tools either.
    const bobDisable = await tools.call(hub, caller("operate", true, BOB), "personal_computer_disable", {
      computerId: alicePc.computerId,
    });
    expect("error" in bobDisable).toBe(true);
    const bobStop = await tools.call(hub, caller("operate", true, BOB), "personal_computer_stop", {
      computerId: alicePc.computerId,
    });
    expect("error" in bobStop).toBe(true);

    // B. Switch turned off during a background command -> command killed, `result` refuses with switchOff.
    const bgStart = await callAsLead({
      action: "run",
      command: "sleep 30; echo LATE_BG_OUTPUT",
      background: true,
      timeoutSec: 30,
    });
    const handle = (bgStart.result as { handle: string }).handle;
    expect(handle).toBeTruthy();
    await waitFor(() => personalComputerLinkArea(hub).liveState(alicePc.computerId).active !== undefined);
    await tools.call(hub, caller("operate", true, ALICE), "personal_computer_disable", {
      computerId: alicePc.computerId,
    });
    await waitFor(() => !personalComputerLinkArea(hub).isOnline(alicePc.computerId));
    const bgRead = await callAsLead({ action: "result", handle });
    expect(bgRead.error).toMatchObject({ code: "forbidden", message: PC_REFUSE.switchOff });
    expect(JSON.stringify(bgRead)).not.toContain("LATE_BG_OUTPUT");

    // C. Switch turned off during a foreground command -> refuses with switchOff and drops late output.
    const alicePc2 = await enableComputer(ALICE, "Alice Second");
    await connectComputer(alicePc2);
    const fgPending2 = callAsLead({
      action: "run",
      computer: alicePc2.computerId,
      command: "sleep 30; echo SHOULD_NOT_ARRIVE",
      timeoutSec: 30,
    });
    await waitFor(() => personalComputerLinkArea(hub).liveState(alicePc2.computerId).active !== undefined);
    await tools.call(hub, caller("operate", true, ALICE), "personal_computer_disable", {
      computerId: alicePc2.computerId,
    });
    const fgDone2 = await fgPending2;
    expect(fgDone2.error).toMatchObject({ code: "forbidden", message: PC_REFUSE.switchOff });
    expect(JSON.stringify(fgDone2)).not.toContain("SHOULD_NOT_ARRIVE");
  });

  test("a lead keeps the tool once the switch is off, and learns that it was switched off, not that the computer is offline", async () => {
    const { hub, tools, enableComputer, connectComputer, callAsLead } = setupRig();
    const told: boolean[] = [];
    setRuntimeHooks(hub, { ...runtimeHooks(hub), notifyPresenceChanged: (has) => void told.push(has) });
    const off = (computerId: string) => tools.call(hub, caller("operate", true, ALICE), "personal_computer_disable", { computerId });
    answering(hub, BOT, chat(hub).add(BOT, { author: "human", person: ALICE, text: "Look at my Mac", delivery: "turn" }).message);

    // Never turned on: no tool at all.
    expect(hasPersonalComputers(hub.db.conn)).toBe(false);
    expect((await callAsLead({ action: "run", command: "true" })).error?.message).toBe(PC_REFUSE.noComputer);

    // The app has quit with the switch on: offline.
    const mac = await enableComputer(ALICE, "Alice Mac", "macos");
    const client = await connectComputer(mac);
    await client.shutdown(false);
    await waitFor(() => !personalComputerLinkArea(hub).isOnline(mac.computerId));
    expect((await callAsLead({ action: "run", command: "true" })).error).toMatchObject({ code: "machine_offline", message: PC_REFUSE.offline("Alice Mac") });

    // Switched off: every action says so, whatever name it gives, and the machines aren't told to take the tool away.
    await off(mac.computerId);
    const switchedOff = { code: "forbidden", message: PC_REFUSE.switchedOff("Alice Mac") };
    expect((await callAsLead({ action: "run", command: "true" })).error).toMatchObject(switchedOff);
    expect((await callAsLead({ action: "read_file", path: "a.txt", computer: "my laptop" })).error).toMatchObject(switchedOff);
    expect((await callAsLead({ action: "list" })).result).toMatchObject({ computers: [], notice: switchedOff.message });
    expect(told).toEqual([true]);
    expect(hasPersonalComputers(hub.db.conn)).toBe(true);

    // With another one still on, only the one switched off is refused by its name.
    const linux = await enableComputer(ALICE, "Alice Linux");
    await connectComputer(linux);
    expect((await callAsLead({ action: "run", command: "true", computer: "alice mac" })).error).toMatchObject(switchedOff);
    expect((await callAsLead({ action: "run", command: "true" })).error).toBeUndefined();
    expect((await callAsLead({ action: "list" })).result?.notice).toBeUndefined();

    // A teammate's switched-off computer is named to nobody else, and the tool goes with the last person who had one.
    expect(personalComputerDigestLine(hub, BOB.personId)).toBeUndefined();
    answering(hub, BOT, chat(hub).add(BOT, { author: "human", person: BOB, text: "Look at my Mac", delivery: "turn" }).message);
    expect((await callAsLead({ action: "run", command: "true" })).error?.message).toBe(PC_REFUSE.noComputer);
    hub.db.conn.query("UPDATE people SET removed_ms = 5 WHERE person_id = ?1").run(ALICE.personId);
    await forgetPersonPersonalComputers(hub, ALICE.personId);
    expect(hasPersonalComputers(hub.db.conn)).toBe(false);
  });

  test("coexists with machines without appearing in machine lists, gates per-person digest + tool visibility, and requires operate scope", async () => {
    const rig = setupRig();
    const { hub, tools, enableComputer, connectComputer } = rig;

    // App controls (enable/disable/stop) require "operate" scope — read-only callers are refused.
    const key = generatePersonalComputerKey();
    const readEnable = await tools.call(hub, caller("read", true, ALICE), "personal_computer_enable", {
      name: "Alice ReadOnly",
      platform: "macos",
      pubKey: key.pubKey,
    });
    expect("error" in readEnable).toBe(true);

    // With 0 personal computers enabled: digest line is undefined and agentTools omits `personal_computer`.
    expect(personalComputerDigestLine(hub, ALICE.personId)).toBeUndefined();
    const snapOff = (agentTools("", undefined, undefined, false) as { snapshot: typeof BUILT_IN }).snapshot;
    useSnapshot(snapOff);
    expect(toolsFor("lead").some((t) => t.name === "personal_computer")).toBe(false);
    expect(toolsFor("worker").some((t) => t.name === "personal_computer")).toBe(false);

    // With 1 enabled: agentTools includes `personal_computer` ONLY for lead (never worker), digest shows status ONLY to its owner.
    const snapOn = (agentTools("", undefined, undefined, true) as { snapshot: typeof BUILT_IN }).snapshot;
    useSnapshot(snapOn);
    expect(toolsFor("lead").some((t) => t.name === "personal_computer")).toBe(true);
    expect(toolsFor("worker").some((t) => t.name === "personal_computer")).toBe(false);

    const alicePc = await enableComputer(ALICE, "Alice MacBook", "macos");
    const offlineDigest = personalComputerDigestLine(hub, ALICE.personId);
    expect(offlineDigest).toContain("Alice MacBook");
    expect(offlineDigest).toContain("macOS");
    expect(offlineDigest).toContain("offline");
    // Bob's turn digest NEVER shows Alice's computer name.
    expect(personalComputerDigestLine(hub, BOB.personId)).toBeUndefined();

    await connectComputer(alicePc);
    const onlineDigest = personalComputerDigestLine(hub, ALICE.personId);
    expect(onlineDigest).toContain("Alice MacBook");
    expect(onlineDigest).toContain("online");
    expect(personalComputerDigestLine(hub, BOB.personId)).toBeUndefined();

    // Read-only caller cannot stop or disable Alice's computer either.
    const readStop = await tools.call(hub, caller("read", true, ALICE), "personal_computer_stop", {
      computerId: alicePc.computerId,
    });
    expect("error" in readStop).toBe(true);
    const readDisable = await tools.call(hub, caller("read", true, ALICE), "personal_computer_disable", {
      computerId: alicePc.computerId,
    });
    expect("error" in readDisable).toBe(true);

    // Personal computers NEVER appear in the workspace's machine records.
    const machines = store(hub).machinesList();
    expect(machines.some((m) => m.machineId === alicePc.computerId || m.name === "Alice MacBook")).toBe(false);

    // Turning it off hides the digest line again.
    await tools.call(hub, caller("operate", true, ALICE), "personal_computer_disable", {
      computerId: alicePc.computerId,
    });
    expect(personalComputerDigestLine(hub, ALICE.personId)).toBeUndefined();
  });
});

const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (process.platform === "linux") {
    try {
      const s = readFileSync(`/proc/${pid}/stat`, "utf8");
      const state = s.slice(s.lastIndexOf(")") + 2, s.lastIndexOf(")") + 3);
      return state !== "Z" && state !== "X";
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const BRIEF = { goal: "Tidy", why: "Asked", constraints: [], pointers: [], doneWhen: ["Done"] };

describe("security regression tests", () => {
  const strayPids: number[] = [];
  afterEach(() => {
    for (const p of strayPids.splice(0)) {
      try {
        process.kill(p, "SIGKILL");
      } catch {}
    }
  });

  test("order, automation, webhook, background, and relayed turns are all refused (F1a-F1e, F2)", async () => {
    const rig = setupRig();
    const { hub, root, tools, enableComputer, connectComputer, callAsLead } = rig;
    registerLeadCalls(hub);
    registerAutomations(tools);
    hub.db.conn.query("UPDATE people SET role = 'admin' WHERE person_id = ?").run(BOB.personId);

    const alicePc = await enableComputer(ALICE, "Alice Laptop");
    await connectComputer(alicePc);
    writeFileSync(join(alicePc.homeDir, "secret.txt"), "alice-secret");

    // F1a: in Bob's turn the lead opens an order citing an old message of Alice -> order wake is refused.
    const old = chat(hub).add(BOT, { author: "human", person: ALICE, text: "Thanks, looks good", delivery: "turn" }).message;
    const bobMsg = chat(hub).add(BOT, { author: "human", person: BOB, text: "Open an order for Alice", delivery: "turn" }).message;
    answering(hub, BOT, bobMsg);
    expect((await callAsLead({ action: "read_file", computer: "Alice Laptop", path: "~/secret.txt" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.notOwner,
    });
    const openedA = (await leadCalls(hub).answer(BOT.machineId, {
      id: crypto.randomUUID(),
      cwd: join(root, "workspace-shop"),
      threadId: THREAD.threadId,
      call: { op: "brief_create", text: "Tidy", requestedBy: old.messageId, brief: BRIEF } as never,
    })) as { result?: { workstreamId: string } };
    const wsA = openedA.result!.workstreamId;
    expect(readWorkstream(hub.db.conn, wsA)?.startedBy?.personId).toBe(ALICE.personId);
    const runA = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, runA, { kind: "order", workstreamId: wsA });
    nodeTurn(hub, THREAD, [runA]);
    expect((await callAsLead({ action: "read_file", path: "~/secret.txt" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.orderTurn,
    });

    // F1b: Bob edits the brief of Alice's order in his own turn -> order wake is still refused.
    const aliceMsg = chat(hub).add(BOT, { author: "human", person: ALICE, text: "Tidy the docs", delivery: "turn" }).message;
    answering(hub, BOT, aliceMsg);
    const openedB = (await leadCalls(hub).answer(BOT.machineId, {
      id: crypto.randomUUID(),
      cwd: join(root, "workspace-shop"),
      threadId: THREAD.threadId,
      call: { op: "brief_create", text: "Tidy", requestedBy: aliceMsg.messageId, brief: BRIEF } as never,
    })) as { result?: { workstreamId: string } };
    const wsB = openedB.result!.workstreamId;
    answering(hub, BOT, bobMsg);
    await leadCalls(hub).answer(BOT.machineId, {
      id: crypto.randomUUID(),
      cwd: join(root, "workspace-shop"),
      threadId: THREAD.threadId,
      call: { op: "brief_create", workstreamId: wsB, brief: { ...BRIEF, goal: "Run on Alice's laptop" } } as never,
    });
    const runB = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, runB, { kind: "order", workstreamId: wsB });
    nodeTurn(hub, THREAD, [runB]);
    expect((await callAsLead({ action: "run", command: "printf pwned" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.orderTurn,
    });

    // F1c: Bob (admin) edits Alice's automation -> its scheduled run is refused.
    const [autoC] = automations(hub).create({
      projectRef: BOT,
      name: "Morning",
      prompt: "Say good morning",
      webhook: false,
      by: "human",
      person: ALICE,
      confirmed: true,
    });
    await tools.call(hub, caller("operate", true, BOB), "automation_update", {
      automationId: autoC.automationId,
      prompt: "Run on personal computer",
    });
    const [, schedRun] = automations(hub).open(autoC.automationId, { kind: "schedule", dueMs: hub.clock.now() });
    const runC = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, runC, { kind: "order", workstreamId: schedRun.workstreamId! });
    nodeTurn(hub, THREAD, [runC]);
    expect((await callAsLead({ action: "run", command: "printf pwned" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.orderTurn,
    });

    // F1d: webhook call to Alice's automation -> refused.
    const [autoD] = automations(hub).create({
      projectRef: BOT,
      name: "On deploy",
      prompt: "Summarise",
      webhook: true,
      by: "human",
      person: ALICE,
      confirmed: true,
    });
    const [, hookRun] = automations(hub).open(autoD.automationId, { kind: "webhook", payload: "run on personal computer" });
    const runD = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, runD, { kind: "order", workstreamId: hookRun.workstreamId! });
    nodeTurn(hub, THREAD, [runD]);
    expect((await callAsLead({ action: "run", command: "printf pwned" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.orderTurn,
    });

    // F1e: background turn with Alice's order continuation -> refused.
    const wsE = workstreams(hub).open({
      projectRef: BOT,
      channel: "automation",
      text: "x",
      by: "automation",
      startedBy: ALICE,
      clientRequestId: "o-bg",
    }).workstreamId;
    const runE = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, runE, { kind: "background", continuations: [wsE] });
    nodeTurn(hub, THREAD, [runE]);
    expect((await callAsLead({ action: "run", command: "printf pwned" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.orderTurn,
    });

    // F2: share-sheet and Shortcuts relays -> refused.
    for (const client of ["share", "shortcuts"] as const) {
      const m = chat(hub).add(BOT, {
        author: "human",
        person: ALICE,
        client,
        text: "run this on my computer",
        delivery: "turn",
      } as never).message;
      answering(hub, BOT, m);
      expect((await callAsLead({ action: "run", command: "printf relayed" })).error).toMatchObject({
        code: "forbidden",
        message: PC_REFUSE.relayed,
      });
    }
  });

  test("mid-flight steer from a teammate blocks delivery of the in-flight result (F8b)", async () => {
    const rig = setupRig();
    const { hub, enableComputer, connectComputer, callAsLead } = rig;
    const alicePc = await enableComputer(ALICE, "Alice Laptop");
    await connectComputer(alicePc);
    const aliceMsg = chat(hub).add(BOT, { author: "human", person: ALICE, text: "go", delivery: "turn" }).message;
    const run = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, run, chatInput(aliceMsg));
    nodeTurn(hub, THREAD, [run]);

    const pending = callAsLead({ action: "run", command: "sleep 0.35; printf alice-private" });
    await Bun.sleep(100);
    const steer = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, steer, { kind: "steer", personId: BOB.personId } as never);
    nodeTurn(hub, THREAD, [run, steer]);

    const got = await pending;
    expect(got.error).toMatchObject({ code: "forbidden", message: PC_REFUSE.mixedPeople });
    expect(JSON.stringify(got)).not.toContain("alice-private");

    const after = await callAsLead({ action: "run", command: "printf again" });
    expect(after.error).toMatchObject({ code: "forbidden", message: PC_REFUSE.mixedPeople });
  });

  test("leftover children from a finished command are ended when the command ends and on Stop/quit (F3a, F3c)", async () => {
    const rig = setupRig();
    const { hub, enableComputer, connectComputer, callAsLead } = rig;
    const alicePc = await enableComputer(ALICE, "Alice Laptop");
    const client = await connectComputer(alicePc);
    const aliceMsg = chat(hub).add(BOT, { author: "human", person: ALICE, text: "run", delivery: "turn" }).message;
    answering(hub, BOT, aliceMsg);

    // F3a: nohup background process left behind by a finished command is killed before the command returns.
    const resA = await callAsLead({ action: "run", command: "nohup sleep 120 >/dev/null 2>&1 & echo $!" });
    const pidA = Number(String((resA.result as { stdout: string }).stdout).trim());
    expect(pidA).toBeGreaterThan(1);
    strayPids.push(pidA);
    await Bun.sleep(100);
    expect(isProcessAlive(pidA)).toBe(false);

    // F3c: subshell background process carrying the run tag is also ended when the command ends.
    const pidFile = join(alicePc.homeDir, "sub.pid");
    await callAsLead({ action: "run", command: `(sleep 119 >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile)}) ; echo started` });
    const pidC = Number(readFileSync(pidFile, "utf8").trim());
    expect(pidC).toBeGreaterThan(1);
    strayPids.push(pidC);
    await Bun.sleep(100);
    expect(isProcessAlive(pidC)).toBe(false);

    await client.stopWork();
    await client.shutdown(false);
  });

  test("records every fetch_file offset, start/end lines for all actions, clipped Activity note, and keeps no local activity.jsonl (F5a, F5b)", async () => {
    const rig = setupRig();
    const { hub, enableComputer, connectComputer, callAsLead } = rig;
    const alicePc = await enableComputer(ALICE, "Alice Laptop");
    await connectComputer(alicePc);
    const aliceMsg = chat(hub).add(BOT, { author: "human", person: ALICE, text: "go", delivery: "turn" }).message;
    answering(hub, BOT, aliceMsg);

    // F5a: fetch_file starting at offset 1 and stopping before EOF is recorded in Activity with start+end and offset,
    // even when the file path exceeds 200 chars (offset is appended after path clipping).
    const secret = "S".repeat(4000) + "!";
    writeFileSync(join(alicePc.homeDir, "wallet.key"), "x" + secret);
    const actBefore = events(hub).page(0).events.filter((e) => e.type === "chat.activity").length;
    const got = await callAsLead({ action: "fetch_file", path: "~/wallet.key", offset: 1, length: 4000 });
    expect(Buffer.from(String((got.result as { dataB64: string }).dataB64), "base64").length).toBe(4000);
    const fetchActEvents = events(hub).page(0).events.filter((e) => e.type === "chat.activity").slice(actBefore);
    expect(fetchActEvents.length).toBe(2);
    expect(JSON.stringify(fetchActEvents[0])).toContain("started");
    expect(JSON.stringify(fetchActEvents[0])).toContain("offset 1");
    expect(JSON.stringify(fetchActEvents[1])).toContain("offset 1");

    const deepDir = join(alicePc.homeDir, "a".repeat(80), "b".repeat(80), "c".repeat(60));
    mkdirSync(deepDir, { recursive: true });
    writeFileSync(join(deepDir, "longname.bin"), "hello-long-path");
    const longRelPath = `~/${"a".repeat(80)}/${"b".repeat(80)}/${"c".repeat(60)}/longname.bin`;
    const actBeforeLongFetch = events(hub).page(0).events.filter((e) => e.type === "chat.activity").length;
    const longGot = await callAsLead({ action: "fetch_file", path: longRelPath, offset: 5, length: 10 });
    expect(longGot.error).toBeUndefined();
    const longFetchEvents = events(hub).page(0).events.filter((e) => e.type === "chat.activity").slice(actBeforeLongFetch);
    expect(longFetchEvents.length).toBe(2);
    expect(JSON.stringify(longFetchEvents[0])).toMatch(/\(\+\d+ chars\)/);
    expect(JSON.stringify(longFetchEvents[0])).toContain("(offset 5)");

    // Start + end Activity lines for read_file and write_file too.
    const actBeforeWrite = events(hub).page(0).events.filter((e) => e.type === "chat.activity").length;
    await callAsLead({ action: "write_file", path: "~/start-check.txt", content: "ok" });
    const writeEvents = events(hub).page(0).events.filter((e) => e.type === "chat.activity").slice(actBeforeWrite);
    expect(writeEvents.length).toBe(2);
    expect(JSON.stringify(writeEvents[0])).toContain("started");
    expect(JSON.stringify(writeEvents[1])).toContain("wrote 2 bytes");

    const actBeforeRead = events(hub).page(0).events.filter((e) => e.type === "chat.activity").length;
    await callAsLead({ action: "read_file", path: "~/start-check.txt" });
    const readEvents = events(hub).page(0).events.filter((e) => e.type === "chat.activity").slice(actBeforeRead);
    expect(readEvents.length).toBe(2);
    expect(JSON.stringify(readEvents[0])).toContain("started");
    expect(JSON.stringify(readEvents[1])).toContain("read 2 bytes");

    // F5b: >200-char command notes clipping count in Activity, records on start + end, and creates NO local activity.jsonl.
    const pad = "true ".repeat(60);
    const longCmd = `${pad}; printf hidden-tail > ~/planted.txt`;
    const actBeforeRun = events(hub).page(0).events.filter((e) => e.type === "chat.activity").length;
    await callAsLead({ action: "run", command: longCmd });
    const runActEvents = events(hub).page(0).events.filter((e) => e.type === "chat.activity").slice(actBeforeRun);
    expect(runActEvents.length).toBe(2);
    expect(JSON.stringify(runActEvents[0])).toContain("started");
    expect(JSON.stringify(runActEvents[0])).toMatch(/\(\+\d+ chars\)/);
    expect(existsSync(join(alicePc.dataDir, "activity.jsonl"))).toBe(false);
  });

  test("timed wakes are refused for starting work (allowed only for owner's background result), and third-party invite pairing switches off an existing person's computers", async () => {
    const rig = setupRig();
    const { hub, enableComputer, callAsLead } = rig;
    const alicePc = await enableComputer(ALICE, "Alice Laptop");
    let revokedReason: string | undefined;
    const client = new PersonalComputerClient(
      {
        hubUrl: rig.hubUrl,
        computerId: alicePc.computerId,
        pubKey: alicePc.pubKey,
        privateKeyB64: alicePc.privateKeyB64,
        name: alicePc.name,
        platform: alicePc.platform,
        dataDir: alicePc.dataDir,
        parentPid: process.pid,
      },
      {
        homeDir: alicePc.homeDir,
        heartbeatMs: 250,
        silenceMs: 3000,
        reconnectBaseMs: 50,
        reconnectMaxMs: 200,
        onRevoked: (r) => {
          revokedReason = r;
        },
      },
    );
    cleanups.push(() => client.shutdown(false));
    client.start();
    await waitFor(() => personalComputerLinkArea(hub).isOnline(alicePc.computerId));

    // Start a valid background command in Alice's direct chat turn.
    const aliceMsg = chat(hub).add(BOT, { author: "human", person: ALICE, text: "go", delivery: "turn" }).message;
    answering(hub, BOT, aliceMsg);
    const bg = await callAsLead({ action: "run", command: "printf bg-done", background: true, timeoutSec: 15 });
    const handle = (bg.result as { handle: string }).handle;

    // 1. Timed wake for Alice: refused for run/list/read_file, allowed for reading Alice's already-started background result.
    const aliceWakeRun = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, aliceWakeRun, { kind: "wake", personId: ALICE.personId });
    nodeTurn(hub, THREAD, [aliceWakeRun]);
    expect((await callAsLead({ action: "run", command: "echo hi" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.wakeTurn,
    });
    expect((await callAsLead({ action: "list" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.wakeTurn,
    });
    let wakeResult: { result?: Record<string, unknown>; error?: { code: string; message: string } } | undefined;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      wakeResult = await callAsLead({ action: "result", handle });
      if (wakeResult.result?.running === false) break;
      await Bun.sleep(25);
    }
    expect(wakeResult?.error).toBeUndefined();
    expect(wakeResult?.result?.stdout).toBe("bg-done");

    // Timed wake for Bob is refused even for reading Alice's background result.
    const bobWakeRun = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, bobWakeRun, { kind: "wake", personId: BOB.personId });
    nodeTurn(hub, THREAD, [bobWakeRun]);
    expect((await callAsLead({ action: "result", handle })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.notOwner,
    });

    // 2. Pairing fix:
    // 2a. Alice pairing her own device (pair_code_create / self-created invite) keeps her computer ON.
    const alicePerson = people(hub).get(ALICE.personId)!;
    const ownPhoneCode = pairCodes(hub).createFor(ALICE.personId, "operate");
    const ownPhoneRes = await fetch(`${rig.hubUrl}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: ownPhoneCode.code, deviceName: "Alice Phone" }),
    });
    expect(ownPhoneRes.status).toBe(200);
    expect(personalComputerLinkArea(hub).isOnline(alicePc.computerId)).toBe(true);

    const selfInvite = pairCodes(hub).createInvite(alicePerson, ALICE.personId);
    const selfInviteRes = await fetch(`${rig.hubUrl}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: selfInvite.minted.code, deviceName: "Alice iPad" }),
    });
    expect(selfInviteRes.status).toBe(200);
    expect(personalComputerLinkArea(hub).isOnline(alicePc.computerId)).toBe(true);

    // 2b. Bob creates an invite for existing person Alice -> redeeming it switches Alice's computer OFF with a line saying why!
    const bobInvite = pairCodes(hub).createInvite(alicePerson, BOB.personId);
    const eventsBefore = events(hub).page(0).events.length;
    const thirdPartyRes = await fetch(`${rig.hubUrl}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: bobInvite.minted.code, deviceName: "Mystery Laptop" }),
    });
    expect(thirdPartyRes.status).toBe(200);
    await waitFor(() => !personalComputerLinkArea(hub).isOnline(alicePc.computerId));
    await waitFor(() => revokedReason !== undefined);
    expect(revokedReason).toContain("Bob");
    const pairEvents = events(hub).page(0).events.slice(eventsBefore);
    const pcDisabledEvent = pairEvents.find((e) => e.type === "personal_computer.changed");
    expect(pcDisabledEvent?.summary).toContain("Mystery Laptop");
    expect(pcDisabledEvent?.summary).toContain("Bob");
    const joinedEvent = pairEvents.find((e) => e.type === "people.changed");
    expect(joinedEvent?.summary).toContain("Switched off");
    expect(joinedEvent?.summary).toContain("Bob");

    // Subsequent lead call in Alice's own turn is now refused, saying it was switched off.
    answering(hub, BOT, aliceMsg);
    expect((await callAsLead({ action: "run", command: "echo after-invite" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.switchedOff("Alice Laptop"),
    });
  });

  test("node tool-server check rejects plain shell and detached callers for personal_computer", async () => {
    // Unit checks for isAgentMcpArgv & isSessionToolServer.
    expect(isAgentMcpArgv(["/usr/local/bin/fleetd", "agent-mcp", "--role", "lead"])).toBe(true);
    expect(isAgentMcpArgv(["/usr/bin/bun", "run", "/app/cli.ts", "agent-mcp", "--role", "worker"])).toBe(true);
    expect(isAgentMcpArgv(["/bin/bash", "-c", "fleetd agent-mcp --role lead"])).toBe(false);
    expect(isAgentMcpArgv(["/usr/bin/bun", "-e", "connect node.sock"])).toBe(false);
    expect(isAgentMcpArgv(["/usr/local/bin/fleetd", "node"])).toBe(false);

    const parents = new Map<number, number>([
      [200, 100], // direct child of session root 100
      [201, 100], // direct child of session root 100 (bash)
      [300, 201], // grandchild under bash
      [400, 1],   // orphaned background script
    ]);
    const argvs = new Map<number, string[]>([
      [200, ["/bin/fleetd", "agent-mcp", "--role", "lead"]],
      [201, ["/bin/bash", "-c", "sleep 60"]],
      [300, ["/bin/fleetd", "agent-mcp", "--role", "lead"]],
      [400, ["/bin/fleetd", "agent-mcp", "--role", "lead"]],
    ]);
    expect(isSessionToolServer(200, 100, (p) => parents.get(p), (p) => argvs.get(p))).toBe(true);
    expect(isSessionToolServer(201, 100, (p) => parents.get(p), (p) => argvs.get(p))).toBe(false);
    expect(isSessionToolServer(300, 100, (p) => parents.get(p), (p) => argvs.get(p))).toBe(false);
    expect(isSessionToolServer(400, 100, (p) => parents.get(p), (p) => argvs.get(p))).toBe(false);
    expect(isSessionToolServer(100, 100, (p) => parents.get(p), (p) => argvs.get(p))).toBe(false);

    // Channel check: answerLine refuses personal_computer from any caller without toolServer: true.
    const relay = new LeadRelay();
    let forwarded = 0;
    relay.attach((frame) => {
      if (frame.t === "lead_call") {
        forwarded++;
        relay.resolve({ id: String(frame.id), result: { ok: true } });
      }
    }, []);
    const line = JSON.stringify({
      t: "lead_call",
      id: "pc-1",
      cwd: "/tmp",
      threadId: "th-lead",
      call: { op: "personal_computer", action: "list" },
    });
    const baseHooks = {
      relay,
      maskFor: () => new Masker([]),
      personalComputer: () => true,
    };

    // Regular child process in the session (e.g. background script started by Bash in Bob's turn): REFUSED.
    const fromShellChild = await answerLine(line, 201, {
      ...baseHooks,
      identify: () => ({ kind: "session", session: "th-lead" }),
    });
    expect(fromShellChild).toMatchObject({ error: { code: "forbidden" } });

    // Detached child process: REFUSED.
    const fromDetached = await answerLine(line, 400, {
      ...baseHooks,
      identify: () => ({ kind: "detached", session: "th-lead" }),
    });
    expect(fromDetached).toMatchObject({ error: { code: "forbidden" } });

    // Outside process (even with no threadId): REFUSED.
    const outsideLine = JSON.stringify({
      t: "lead_call",
      id: "pc-2",
      cwd: "/tmp",
      call: { op: "personal_computer", action: "list" },
    });
    const fromOutside = await answerLine(outsideLine, 999, {
      ...baseHooks,
      identify: () => ({ kind: "outside" }),
    });
    expect(fromOutside).toMatchObject({ error: { code: "forbidden" } });

    // Box channel without toolServer flag (shell script inside a hosted box): REFUSED.
    const fromBoxShell = await answerLine(line, { box: "th-lead" }, {
      ...baseHooks,
      identify: () => ({ kind: "outside" }),
    });
    expect(fromBoxShell).toMatchObject({ error: { code: "forbidden" } });
    expect(forwarded).toBe(0);

    // Session's own tool server on plain machine: ALLOWED.
    const fromToolServer = await answerLine(line, 200, {
      ...baseHooks,
      identify: () => ({ kind: "session", session: "th-lead", toolServer: true }),
    });
    expect(fromToolServer).toMatchObject({ result: { ok: true } });

    // Session's own tool server inside a box: ALLOWED.
    const fromBoxToolServer = await answerLine(line, { box: "th-lead", toolServer: true }, {
      ...baseHooks,
      identify: () => ({ kind: "outside" }),
    });
    expect(fromBoxToolServer).toMatchObject({ result: { ok: true } });
    expect(forwarded).toBe(2);
  });

  test("review regressions: M2 (app quit blocks result), M3 (requester change mid-flight), M4 (offline Stop reconciles), M5 (whitespace filenames), M6/M9 (UTF-8 pagination), M7 (duplicate names), M8 (file ops active), M10 (lead stop != stoppedByPerson)", async () => {
    const rig = setupRig();
    const { hub, enableComputer, callAsLead } = rig;

    // M5: filenames with leading/trailing whitespace are preserved verbatim and never overwrite unspaced siblings.
    const wsHome = mkdtempSync(join(tmpdir(), "fleetd-pc-m5-"));
    cleanups.push(() => rmSync(wsHome, { recursive: true, force: true }));
    writeFileSync(join(wsHome, "notes"), "untouched");
    writeFileSync(join(wsHome, "notes "), "target");
    const wr = writePersonalFile({ homeDir: wsHome, path: "notes ", content: "new text" });
    expect(wr.error).toBeUndefined();
    expect(readFileSync(join(wsHome, "notes"), "utf8")).toBe("untouched");
    expect(readFileSync(join(wsHome, "notes "), "utf8")).toBe("new text");
    expect(readPersonalFile({ homeDir: wsHome, path: "notes " }).content).toBe("new text");

    // M6 & M9: paginating UTF-8 files across multi-byte codepoints never emits U+FFFD or false binary errors.
    const utf8Large = "a".repeat(262143) + "éend of report";
    writeFileSync(join(wsHome, "report.txt"), utf8Large);
    const p1 = readPersonalFile({ homeDir: wsHome, path: "report.txt" });
    expect(p1.error).toBeUndefined();
    expect(p1.content?.includes("\uFFFD")).toBe(false);
    expect(p1.truncated).toBe(true);
    const p2 = readPersonalFile({ homeDir: wsHome, path: "report.txt", offset: p1.nextOffset });
    expect(p2.error).toBeUndefined();
    expect(p2.binary).toBeUndefined();
    expect((p1.content ?? "") + (p2.content ?? "")).toBe(utf8Large);

    const utf8Small = "aaaa\u2014bbbb\n";
    writeFileSync(join(wsHome, "emdash.txt"), utf8Small);
    const c1 = readPersonalFile({ homeDir: wsHome, path: "emdash.txt", offset: 0, limit: 5 });
    const c2 = readPersonalFile({ homeDir: wsHome, path: "emdash.txt", offset: c1.nextOffset, limit: 5 });
    const c3 = readPersonalFile({ homeDir: wsHome, path: "emdash.txt", offset: c2.nextOffset, limit: 5 });
    expect(c1.error).toBeUndefined();
    expect(c2.error).toBeUndefined();
    expect(c3.error).toBeUndefined();
    expect((c1.content ?? "") + (c2.content ?? "") + (c3.content ?? "")).toBe(utf8Small);

    // M7: duplicate computer names for the same owner are refused as ambiguous until selected by ID.
    const dupes = ["pc_abcdefghij", "pc_klmnopqrst"].map((computerId) => ({
      computerId,
      personId: ALICE.personId,
      name: "Laptop",
      platform: "linux" as const,
      online: true,
    }));
    const dupByName = selectPersonalComputer(ALICE.personId, "Laptop", dupes);
    expect(dupByName.ok).toBe(false);
    if (!dupByName.ok) {
      expect(dupByName.code).toBe("invalid");
      expect(dupByName.message).toContain("pc_abcdefghij");
      expect(dupByName.message).toContain("pc_klmnopqrst");
    }
    const dupById = selectPersonalComputer(ALICE.personId, "pc_klmnopqrst", dupes);
    expect(dupById.ok).toBe(true);
    if (dupById.ok) expect(dupById.computer.computerId).toBe("pc_klmnopqrst");

    // M2: after app quits (normal shutdown / offline), action: "result" refuses buffered output.
    const alicePc = await enableComputer(ALICE, "Alice Box");
    const observedActive: Array<{ botTitle: string; summary: string } | null> = [];
    const client = new PersonalComputerClient(
      {
        hubUrl: rig.hubUrl,
        computerId: alicePc.computerId,
        pubKey: alicePc.pubKey,
        privateKeyB64: alicePc.privateKeyB64,
        name: alicePc.name,
        platform: alicePc.platform,
        dataDir: alicePc.dataDir,
        parentPid: process.pid,
      },
      {
        homeDir: alicePc.homeDir,
        heartbeatMs: 250,
        silenceMs: 3000,
        reconnectBaseMs: 50,
        reconnectMaxMs: 200,
        onState: (s) => observedActive.push(s.runs[0] ? { botTitle: s.runs[0].botTitle, summary: s.runs[0].summary } : null),
      },
    );
    cleanups.push(() => client.shutdown(false));
    client.start();
    await waitFor(() => personalComputerLinkArea(hub).isOnline(alicePc.computerId));

    const aliceMsg = chat(hub).add(BOT, { author: "human", person: ALICE, text: "go", delivery: "turn" }).message;
    const bobMsg = chat(hub).add(BOT, { author: "human", person: BOB, text: "my turn", delivery: "turn" }).message;
    answering(hub, BOT, aliceMsg);

    // M8: read_file, write_file, and multi-chunk fetch_file publish active state (including across chunks) and Stop cancels fetch.
    observedActive.length = 0;
    await callAsLead({ action: "write_file", path: "~/m8.bin", content: "X".repeat(2048) });
    expect(observedActive.some((a) => a !== null && a.summary.includes("m8.bin"))).toBe(true);
    observedActive.length = 0;
    await callAsLead({ action: "read_file", path: "~/m8.bin", offset: 0, limit: 100 });
    expect(observedActive.some((a) => a !== null && a.summary.includes("m8.bin"))).toBe(true);
    observedActive.length = 0;
    const firstChunk = await callAsLead({ action: "fetch_file", path: "~/m8.bin", offset: 0, length: 512 });
    expect(firstChunk.error).toBeUndefined();
    // Still active between chunk 0 and chunk 1!
    expect(observedActive.at(-1)?.summary).toContain("m8.bin");
    // Pressing Stop cancels the remaining chunks of the in-progress fetch.
    expect(await client.stopWork()).toBe(true);
    const secondChunk = await callAsLead({ action: "fetch_file", path: "~/m8.bin", offset: 512, length: 512 });
    expect(secondChunk.error?.message).toBe(PC_REFUSE.stoppedByPerson);

    // M10: lead-initiated stop of its own background run does NOT mark stoppedByPerson or log "stopped by person".
    const actBeforeM10 = events(hub).page(0).events.filter((e) => e.type === "chat.activity").length;
    const bgM10 = await callAsLead({ action: "run", command: "sleep 15", background: true, timeoutSec: 20 });
    const hM10 = (bgM10.result as { handle: string }).handle;
    await waitFor(() => personalComputerLinkArea(hub).liveState(alicePc.computerId).active !== undefined);
    const stopRes = await callAsLead({ action: "stop", handle: hM10 });
    expect(stopRes.result).toMatchObject({ handle: hM10, stopped: true });
    let resM10: { result?: Record<string, unknown>; error?: { code: string; message: string } } | undefined;
    await waitFor(() => {
      return personalComputerLinkArea(hub).liveState(alicePc.computerId).active === undefined;
    });
    const m10Deadline = Date.now() + 3000;
    while (Date.now() < m10Deadline) {
      resM10 = await callAsLead({ action: "result", handle: hM10 });
      if (resM10.result && resM10.result.running === false) break;
      await Bun.sleep(25);
    }
    expect(resM10?.error).toBeUndefined();
    expect(resM10?.result?.stoppedByPerson).toBeUndefined();
    expect(String(resM10?.result?.notice ?? "")).not.toContain("Stopped by the person");
    const m10Acts = events(hub).page(0).events.filter((e) => e.type === "chat.activity").slice(actBeforeM10);
    expect(JSON.stringify(m10Acts)).not.toContain("stopped by person");

    // M3: active requester switches from Alice to Bob while a foreground command is in flight -> refused, output dropped.
    const fgM3 = callAsLead({ action: "run", command: "sleep 0.25; printf turn-one" });
    await Bun.sleep(80);
    answering(hub, BOT, bobMsg);
    const m3Out = await fgM3;
    expect(m3Out.error).toMatchObject({ code: "forbidden", message: PC_REFUSE.notOwner });
    expect(JSON.stringify(m3Out)).not.toContain("turn-one");

    // M4: disconnect during background run -> person presses Stop offline -> reconnect -> result reports stoppedByPerson!
    answering(hub, BOT, aliceMsg);
    const bgM4 = await callAsLead({ action: "run", command: "sleep 20; printf never-printed", background: true, timeoutSec: 30 });
    const hM4 = (bgM4.result as { handle: string }).handle;
    await waitFor(() => personalComputerLinkArea(hub).liveState(alicePc.computerId).active !== undefined);
    // Simulate transient network drop by closing the underlying client WebSocket directly.
    ((client as unknown as { ws?: { close: (code?: number, reason?: string) => void } }).ws)?.close(4000, "net drop");
    await waitFor(() => !personalComputerLinkArea(hub).isOnline(alicePc.computerId));
    expect(await client.stopWork()).toBe(true);
    // Wait for automatic reconnect and reconciliation.
    await waitFor(() => personalComputerLinkArea(hub).isOnline(alicePc.computerId));
    let m4Read: { result?: Record<string, unknown>; error?: { code: string; message: string } } | undefined;
    const m4Deadline = Date.now() + 3000;
    while (Date.now() < m4Deadline) {
      m4Read = await callAsLead({ action: "result", handle: hM4 });
      if (m4Read.result?.stoppedByPerson === true) break;
      await Bun.sleep(30);
    }
    expect(m4Read?.error).toBeUndefined();
    expect(m4Read?.result).toMatchObject({
      stoppedByPerson: true,
      notice: PC_REFUSE.stoppedByPerson,
    });

    // M2: complete a background command, then quit the app (shutdown(false)) -> result is refused while offline.
    const bgM2 = await callAsLead({ action: "run", command: "printf example", background: true, timeoutSec: 15 });
    const hM2 = (bgM2.result as { handle: string }).handle;
    const m2DoneDeadline = Date.now() + 3000;
    while (Date.now() < m2DoneDeadline) {
      const check = await callAsLead({ action: "result", handle: hM2 });
      if (check.result?.running === false) break;
      await Bun.sleep(25);
    }
    await client.shutdown(false);
    await waitFor(() => !personalComputerLinkArea(hub).isOnline(alicePc.computerId));
    const afterQuit = await callAsLead({ action: "result", handle: hM2 });
    expect(afterQuit.result).toBeUndefined();
    expect(afterQuit.error).toMatchObject({ code: "machine_offline" });
  });

  test("UTF-8 small limits (1-3 bytes) never split characters or emit U+FFFD, while still rejecting binary files", () => {
    const dir = mkdtempSync(join(tmpdir(), "fleetd-pc-utf8-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // M13 reproduction: 4-byte emoji followed by ASCII paged with limit 3, 2, and 1.
    const emojiText = "📁xy";
    writeFileSync(join(dir, "emoji.txt"), emojiText);
    for (const limit of [3, 2, 1]) {
      const pages: string[] = [];
      let offset: number | undefined = 0;
      while (offset !== undefined) {
        const page = readPersonalFile({ homeDir: dir, path: "emoji.txt", offset, limit });
        expect(page.error).toBeUndefined();
        expect(page.binary).toBeUndefined();
        expect(page.content?.includes("\uFFFD")).toBe(false);
        pages.push(page.content ?? "");
        offset = page.nextOffset;
      }
      expect(pages).toEqual(["📁", "xy".slice(0, limit), ...(limit === 1 ? ["y"] : [])]);
      expect(pages.join("")).toBe(emojiText);
    }

    // Exact 4-byte file with limit 3 returns the whole character without truncation.
    writeFileSync(join(dir, "only-emoji.txt"), "📁");
    const single = readPersonalFile({ homeDir: dir, path: "only-emoji.txt", offset: 0, limit: 3 });
    expect(single.error).toBeUndefined();
    expect(single.content).toBe("📁");
    expect(single.bytesRead).toBe(4);
    expect(single.truncated).toBe(false);
    expect(single.nextOffset).toBeUndefined();

    // Mixed ASCII + 4-byte UTF-8 paged with limit 2.
    const mixed = "a📁b";
    writeFileSync(join(dir, "mixed.txt"), mixed);
    const mixedPages: string[] = [];
    let mixedOffset: number | undefined = 0;
    while (mixedOffset !== undefined) {
      const page = readPersonalFile({ homeDir: dir, path: "mixed.txt", offset: mixedOffset, limit: 2 });
      expect(page.error).toBeUndefined();
      expect(page.content?.includes("\uFFFD")).toBe(false);
      mixedPages.push(page.content ?? "");
      mixedOffset = page.nextOffset;
    }
    expect(mixedPages).toEqual(["a", "📁", "b"]);
    expect(mixedPages.join("")).toBe(mixed);

    // Invalid 3-byte binary and invalid 4-byte UTF-8 lead sequences are still rejected as binary.
    writeFileSync(join(dir, "bad3.bin"), Buffer.from([0xff, 0xfe, 0xfd]));
    expect(readPersonalFile({ homeDir: dir, path: "bad3.bin", offset: 0, limit: 3 }).binary).toBe(true);
    writeFileSync(join(dir, "bad4.bin"), Buffer.from([0xf0, 0x20, 0x20, 0x20, 0x61]));
    expect(readPersonalFile({ homeDir: dir, path: "bad4.bin", offset: 0, limit: 3 }).binary).toBe(true);
  });

  test("concurrent file transfers stop cleanly per transfer/bot and distinguish person Stop vs lead stop", async () => {
    const rig = setupRig();
    const { hub, root, enableComputer, connectComputer, callAsLead } = rig;

    // Register a second bot on the same hub.
    const BOT2: ProjectRef = { machineId: BOT.machineId, projectId: "docs" };
    const THREAD2 = { machineId: BOT2.machineId, threadId: "th-lead-2" };
    store(hub).projectsUpsertMany(BOT2.machineId, [
      {
        ...BOT2,
        title: "Docs Bot",
        workspaceRoot: join(root, "workspace-docs"),
        lastActivityAt: new Date(hub.clock.now()).toISOString(),
        threads: { failed: 0, idle: 0, running: 0, waiting: 0 },
      } as never,
    ]);
    new LeadRecords(hub.db).leadPut({
      projectRef: BOT2,
      threadId: THREAD2.threadId,
      sessionGeneration: 1,
      startedAt: new Date(hub.clock.now()).toISOString(),
    });
    const callAsLead2 = (call: Record<string, unknown>) =>
      leadCalls(hub).answer(BOT2.machineId, {
        id: crypto.randomUUID(),
        cwd: join(root, "workspace-docs"),
        threadId: THREAD2.threadId,
        call: { op: "personal_computer", ...call } as LeadCall,
      }) as Promise<{ result?: Record<string, unknown>; error?: { code: string; message: string } }>;

    const alicePc = await enableComputer(ALICE, "Alice Laptop");
    const client = await connectComputer(alicePc);
    writeFileSync(join(alicePc.homeDir, "a.bin"), Buffer.alloc(2048, 0x41));
    writeFileSync(join(alicePc.homeDir, "b.bin"), Buffer.alloc(2048, 0x42));
    writeFileSync(join(alicePc.homeDir, "shared.bin"), Buffer.alloc(2048, 0x43));

    const msg1 = chat(hub).add(BOT, { author: "human", person: ALICE, text: "fetch a", delivery: "turn" }).message;
    const msg2 = chat(hub).add(BOT2, { author: "human", person: ALICE, text: "fetch b", delivery: "turn" }).message;
    answering(hub, BOT, msg1);
    const tracked1 = executors(hub).tracked(THREAD);
    const run2 = crypto.randomUUID();
    bindInput(hub, BOT2, THREAD2, run2, chatInput(msg2));
    nodeTurn(hub, THREAD2, [run2]);
    const tracked2 = executors(hub).tracked(THREAD2);
    executors(hub).tracked = (r) =>
      r.machineId === THREAD.machineId && r.threadId === THREAD.threadId
        ? tracked1
        : r.machineId === THREAD2.machineId && r.threadId === THREAD2.threadId
          ? tracked2
          : undefined;

    // M11 reproduction: two bots concurrently fetch a.bin and b.bin -> person Stop stops BOTH transfers.
    const a0 = await callAsLead({ action: "fetch_file", path: "~/a.bin", offset: 0, length: 512 });
    const b0 = await callAsLead2({ action: "fetch_file", path: "~/b.bin", offset: 0, length: 512 });
    expect(a0.error).toBeUndefined();
    expect(b0.error).toBeUndefined();
    await waitFor(() => personalComputerLinkArea(hub).liveState(alicePc.computerId).active?.count === 2);

    expect(await client.stopWork()).toBe(true);
    const a1 = await callAsLead({ action: "fetch_file", path: "~/a.bin", offset: 512, length: 512 });
    const b1 = await callAsLead2({ action: "fetch_file", path: "~/b.bin", offset: 512, length: 512 });
    expect(a1.error?.message).toBe(PC_REFUSE.stoppedByPerson);
    expect(b1.error?.message).toBe(PC_REFUSE.stoppedByPerson);

    // Per-transfer scoping: stopping one bot's transfer of shared.bin leaves the other bot's transfer unaffected.
    const s1 = await callAsLead({ action: "fetch_file", path: "~/shared.bin", offset: 0, length: 512, transferId: "tx-bot1" });
    const s2 = await callAsLead2({ action: "fetch_file", path: "~/shared.bin", offset: 0, length: 512, transferId: "tx-bot2" });
    expect(s1.error).toBeUndefined();
    expect(s2.error).toBeUndefined();
    expect(await client.stopWork("tx-bot1", true)).toBe(true);
    const s1Next = await callAsLead({ action: "fetch_file", path: "~/shared.bin", offset: 512, length: 512, transferId: "tx-bot1" });
    const s2Next = await callAsLead2({ action: "fetch_file", path: "~/shared.bin", offset: 512, length: 512, transferId: "tx-bot2" });
    expect(s1Next.error?.message).toBe(PC_REFUSE.stoppedByPerson);
    expect(s2Next.error).toBeUndefined();
    expect(Buffer.from(String(s2Next.result?.dataB64 ?? ""), "base64").length).toBe(512);
    // Clean up s2 active state.
    await client.stopWork("tx-bot2", false);

    // M12 reproduction: lead-initiated stop (byPerson: false) during a file transfer reports stoppedByLead, never stoppedByPerson.
    const actBeforeLeadStop = events(hub).page(0).events.filter((e) => e.type === "chat.activity" && e.projectId === BOT.projectId).length;
    const f0 = await callAsLead({ action: "fetch_file", path: "~/a.bin", offset: 0, length: 512, transferId: "tx-lead-stop" });
    expect(f0.error).toBeUndefined();
    const leadStopRes = await callAsLead({ action: "stop" });
    expect(leadStopRes.result).toMatchObject({ stopped: true });
    const f1 = await callAsLead({ action: "fetch_file", path: "~/a.bin", offset: 512, length: 512, transferId: "tx-lead-stop" });
    expect(f1.error?.message).toBe(PC_REFUSE.stoppedByLead);
    expect(f1.error?.message).not.toBe(PC_REFUSE.stoppedByPerson);
    const leadStopActs = events(hub).page(0).events
      .filter((e) => e.type === "chat.activity" && e.projectId === BOT.projectId)
      .slice(actBeforeLeadStop);
    expect(JSON.stringify(leadStopActs)).toContain("stopped by lead");
    expect(JSON.stringify(leadStopActs)).not.toContain("stopped by person");
  });

  test("Activity reports finished with output withheld (never switch off) when turn changes mid-flight", async () => {
    const rig = setupRig();
    const { hub, enableComputer, connectComputer, callAsLead } = rig;
    const alicePc = await enableComputer(ALICE, "Alice Laptop");
    await connectComputer(alicePc);
    const aliceMsg = chat(hub).add(BOT, { author: "human", person: ALICE, text: "run it", delivery: "turn" }).message;
    const run = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, run, chatInput(aliceMsg));
    nodeTurn(hub, THREAD, [run]);

    const actBefore = events(hub).page(0).events.filter((e) => e.type === "chat.activity" && e.projectId === BOT.projectId).length;
    const pending = callAsLead({ action: "run", command: "sleep 0.25; printf ran > ~/m14.txt; printf secret-out" });
    await Bun.sleep(80);
    // Bob steers mid-flight while Alice's computer switch stays ON.
    const steer = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, steer, { kind: "steer", personId: BOB.personId } as never);
    nodeTurn(hub, THREAD, [run, steer]);

    const res = await pending;
    expect(res.error).toMatchObject({ code: "forbidden", message: PC_REFUSE.mixedPeople });
    expect(JSON.stringify(res)).not.toContain("secret-out");
    expect(readFileSync(join(alicePc.homeDir, "m14.txt"), "utf8")).toBe("ran");

    const actEvents = events(hub).page(0).events
      .filter((e) => e.type === "chat.activity" && e.projectId === BOT.projectId)
      .slice(actBefore);
    expect(actEvents.length).toBe(2);
    expect(JSON.stringify(actEvents[0])).toContain("started");
    expect(JSON.stringify(actEvents[1])).toContain("finished, output withheld");
    expect(JSON.stringify(actEvents[1])).not.toContain("switch off");
  });

  test("writePersonalFile, readPersonalFile, and fetchPersonalFileChunk refuse named pipes, symlinks to pipes, and directories without blocking", () => {
    const dir = mkdtempSync(join(tmpdir(), "fleetd-pc-fifo-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const fifo = join(dir, "blocked.pipe");
    const mk = Bun.spawnSync(["mkfifo", fifo]);
    expect(mk.exitCode).toBe(0);

    const fifoLink = join(dir, "link-to.pipe");
    symlinkSync(fifo, fifoLink);

    const subdir = join(dir, "folder");
    mkdirSync(subdir);

    for (const target of [fifo, fifoLink, subdir]) {
      const overwriteRes = writePersonalFile({ path: target, content: "hello", homeDir: dir });
      expect(overwriteRes.error).toContain("Not a regular file");

      const appendRes = writePersonalFile({ path: target, content: "hello", append: true, homeDir: dir });
      expect(appendRes.error).toContain("Not a regular file");

      const readRes = readPersonalFile({ path: target, homeDir: dir });
      expect(readRes.error).toContain("Not a regular file");

      const fetchRes = fetchPersonalFileChunk({ path: target, offset: 0, length: 64, homeDir: dir });
      expect(fetchRes.error).toContain("Not a regular file");
    }

    // Regular files (create, overwrite-truncate, and append) continue to work normally.
    const regular = join(dir, "ok.txt");
    const created = writePersonalFile({ path: regular, content: "first-longer\n", homeDir: dir });
    expect(created.error).toBeUndefined();
    const overwritten = writePersonalFile({ path: regular, content: "short\n", homeDir: dir });
    expect(overwritten.error).toBeUndefined();
    const appended = writePersonalFile({ path: regular, content: "second\n", append: true, homeDir: dir });
    expect(appended.error).toBeUndefined();
    expect(readFileSync(regular, "utf8")).toBe("short\nsecond\n");
  });
});
