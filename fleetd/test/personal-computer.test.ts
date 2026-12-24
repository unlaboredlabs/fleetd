// Comprehensive tests for "Let bots use this computer" (self-hosted hub, `/personal/link`, turn-owner authorization,
// Stop & switch-off late-result blocking, Activity & local history, secret masking, fetch_file through agent-mcp,
// coexistence without touching machines, and conditional tool/digest visibility).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handle as handleAgentMcp, type LeadDeps } from "../src/cli/agent_mcp/index.ts";
import { toolsFor, useSnapshot, BUILT_IN } from "../src/cli/agent_mcp/tools.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { chat } from "../src/hub/chat/index.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { leadCalls, type LeadCall } from "../src/hub/lead_calls/index.ts";
import { bindInput, chatInput } from "../src/hub/leads/inputs.ts";
import { LeadRecords, threadOf } from "../src/hub/leads/records.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { removeFromWorkspace } from "../src/hub/people/leave.ts";
import {
  personalComputerDigestLine,
  personalComputerLinkArea,
  personalComputerTurnOwner,
  wirePersonalComputers,
} from "../src/hub/personal_computers/index.ts";
import { register as registerPersonalComputers } from "../src/hub/personal_computers/tools.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { HIDDEN, Masker } from "../src/node/mask.ts";
import { agentTools, answerLine, LeadRelay } from "../src/node/lead/channel.ts";
import { PersonalComputerClient } from "../src/personal_computer/client.ts";
import { readActivityHistory } from "../src/personal_computer/history.ts";
import { generatePersonalComputerKey } from "../src/personal_computer/key.ts";
import {
  PC_FETCH_CHUNK_BYTES,
  PC_OUTPUT_BYTES,
  PC_REFUSE,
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

    // 8. Order follow-up counts as its starter's (including automations via startedBy):
    //    - Bob's order cannot use Alice's computer
    //    - Unowned order (no startedBy) is refused
    //    - Mixed orders (Alice's + Bob's) is refused
    //    - Alice's order CAN use Alice's computer!
    const bobOrder = workstreams(hub).open({
      projectRef: BOT,
      channel: "automation",
      text: "Bob automation task",
      by: "automation",
      startedBy: BOB,
      clientRequestId: "ord-bob",
    }).workstreamId;
    const aliceOrder = workstreams(hub).open({
      projectRef: BOT,
      channel: "automation",
      text: "Alice automation task",
      by: "automation",
      startedBy: ALICE,
      clientRequestId: "ord-alice",
    }).workstreamId;
    const unownedOrder = workstreams(hub).open({
      projectRef: BOT,
      channel: "api",
      text: "Unowned order",
      by: "api",
      clientRequestId: "ord-none",
    }).workstreamId;

    const rBobOrder = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, rBobOrder, { kind: "order", workstreamId: bobOrder });
    nodeTurn(hub, THREAD, [rBobOrder]);
    expect((await callAsLead({ action: "run", computer: "Alice Laptop", command: "echo hi" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.notOwner,
    });

    const rUnowned = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, rUnowned, { kind: "order", workstreamId: unownedOrder });
    nodeTurn(hub, THREAD, [rUnowned]);
    expect((await callAsLead({ action: "list" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.unownedOrder,
    });

    const rMixedOrders = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, rMixedOrders, { kind: "background", continuations: [aliceOrder, bobOrder] });
    nodeTurn(hub, THREAD, [rMixedOrders]);
    expect((await callAsLead({ action: "list" })).error).toMatchObject({
      code: "forbidden",
      message: PC_REFUSE.mixedOrders,
    });

    const rAliceOrder = crypto.randomUUID();
    bindInput(hub, BOT, THREAD, rAliceOrder, { kind: "order", workstreamId: aliceOrder });
    nodeTurn(hub, THREAD, [rAliceOrder]);
    const okOrderRun = await callAsLead({ action: "run", command: "printf order-ok" });
    expect(okOrderRun.error).toBeUndefined();
    expect(okOrderRun.result).toMatchObject({ stdout: "order-ok", exitCode: 0 });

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
      { box: THREAD.threadId },
      {
        relay,
        identify: () => ({ kind: "session", session: THREAD.threadId }),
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

    // 6. Bot Activity and local `<dataDir>/activity.jsonl` recorded every use.
    const activityEvents = events(hub)
      .page(0)
      .events.filter((e) => e.type === "chat.activity" && e.projectId === BOT.projectId);
    expect(activityEvents.length).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(activityEvents)).not.toContain(fakePemBody);

    const localHistory = readActivityHistory(alicePc.dataDir);
    expect(localHistory.length).toBeGreaterThanOrEqual(5);
    expect(localHistory.some((e) => e.botTitle === "Shop Bot" && e.action === "run" && e.status === "ok")).toBe(true);
    expect(localHistory.some((e) => e.action === "fetch_file" && e.status === "ok")).toBe(true);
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

  test("coexists with machines without appearing in machine lists, and gates tool + digest visibility", async () => {
    const rig = setupRig();
    const { hub, tools, enableComputer, connectComputer } = rig;

    // With 0 personal computers enabled: digest line is undefined and agentTools omits `personal_computer`.
    expect(personalComputerDigestLine(hub)).toBeUndefined();
    const snapOff = (agentTools("", undefined, undefined, false) as { snapshot: typeof BUILT_IN }).snapshot;
    useSnapshot(snapOff);
    expect(toolsFor("lead").some((t) => t.name === "personal_computer")).toBe(false);
    expect(toolsFor("worker").some((t) => t.name === "personal_computer")).toBe(false);

    // With 1 enabled: agentTools includes `personal_computer` ONLY for lead (never worker), digest shows status.
    const snapOn = (agentTools("", undefined, undefined, true) as { snapshot: typeof BUILT_IN }).snapshot;
    useSnapshot(snapOn);
    expect(toolsFor("lead").some((t) => t.name === "personal_computer")).toBe(true);
    expect(toolsFor("worker").some((t) => t.name === "personal_computer")).toBe(false);

    const alicePc = await enableComputer(ALICE, "Alice MacBook", "macos");
    const offlineDigest = personalComputerDigestLine(hub);
    expect(offlineDigest).toContain("Alice MacBook");
    expect(offlineDigest).toContain("macOS");
    expect(offlineDigest).toContain("offline");

    await connectComputer(alicePc);
    const onlineDigest = personalComputerDigestLine(hub);
    expect(onlineDigest).toContain("Alice MacBook");
    expect(onlineDigest).toContain("online");

    // Personal computers NEVER appear in the workspace's machine records.
    const machines = store(hub).machinesList();
    expect(machines.some((m) => m.machineId === alicePc.computerId || m.name === "Alice MacBook")).toBe(false);

    // Turning it off hides the digest line again.
    await tools.call(hub, caller("operate", true, ALICE), "personal_computer_disable", {
      computerId: alicePc.computerId,
    });
    expect(personalComputerDigestLine(hub)).toBeUndefined();
  });
});
