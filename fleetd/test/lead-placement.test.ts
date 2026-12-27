// Sticky, deterministic lead placement and cross-machine failover (decision leads.no-home-machine):
// bots aren't tied to a machine; leads place on own eligible machines first (sorted by machineId),
// sync masked transcript + no-repo folder at turn end, move after 2 min offline or on machine removal,
// never move back, deliver mid-move messages exactly once, and stop displaced threads on reconnect.
import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { approvals } from "../src/hub/approvals/index.ts";
import { answerPrompt, onThreadEvent } from "../src/hub/approvals/permissions.ts";
import { runsOn as browserRunsOn } from "../src/hub/browser/live.ts";
import { chat } from "../src/hub/chat/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { found } from "../src/hub/executor/sessions.ts";
import { sessionOf } from "../src/hub/intake/chat_file.ts";
import { wire as wireLeads } from "../src/hub/leads/wiring.ts";
import { leads } from "../src/hub/leads/index.ts";
import { LEAD_MOVED_ACTIVITY, leadMovedPrompt } from "../src/hub/leads/moved.ts";
import { CONNECT_MODEL, LEAD_MOVE_AFTER_MS } from "../src/hub/leads/placement.ts";
import { machineAway, sendHeld } from "../src/hub/chat/flow.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { threadMachineOf } from "../src/hub/leads/records.ts";
import { signedOut } from "../src/hub/leads/signed_in.ts";
import { failedStarts } from "../src/hub/leads/start_retry.ts";
import { readFolderCopy, readTranscriptCopy, stopOrphans, syncAfterTurn } from "../src/hub/leads/sync.ts";
import { link } from "../src/hub/link/index.ts";
import { register as registerMachineSetup } from "../src/hub/machine_setup/tools.ts";
import { projectHooks } from "../src/hub/project_lead/hooks.ts";
import { setApprovals } from "../src/hub/project_lead/checker.ts";
import { launch as checkerLaunch, reviewOf } from "../src/hub/project_lead/checker_turn.ts";
import { clones } from "../src/hub/projects/add.ts";
import { repoSkills } from "../src/hub/skills/tools.ts";
import { slots } from "../src/hub/slots/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { hubTaskPorts } from "../src/hub/tasks/ports.ts";
import { packTar } from "../src/shared/folder_copy.ts";
import {
  CAP_CODEX,
  CAP_FOLDER_COPY,
  CAP_FOLDER_MAKE,
  CAP_FOLDER_RESTORE,
  CAP_ISOLATED,
  CAP_LAUNCH_AHEAD,
  CAP_REPOS,
  CAP_SESSION_COPY,
  CAP_SESSION_RESTORE,
  CAP_SKILLS,
  CAP_SYSTEM_PROMPT,
} from "../src/shared/node_link.ts";
import type { SessionCall, SessionReplyFrame } from "../src/shared/sessions.ts";
import { AT, key, kit } from "./work-kit.ts";

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("hub cross-machine failover, turn-end sync, mid-move single answer, and machine removal", () => {
  const ALL_CAPS = [CAP_REPOS, CAP_FOLDER_MAKE, CAP_LAUNCH_AHEAD, CAP_SESSION_COPY, CAP_SESSION_RESTORE, CAP_FOLDER_COPY, CAP_FOLDER_RESTORE, CAP_ISOLATED, CAP_SKILLS, CAP_CODEX, CAP_SYSTEM_PROMPT];

  /** What the update does once to the copies saved before it. */
  const settleCopies = (k: { hub: { db: { conn: { exec(sql: string): unknown } } } }) =>
    k.hub.db.conn.exec(MIGRATIONS.find((m) => m.name.endsWith("_lead_copies_of_their_own"))!.sql);

  async function setupTwoNodes() {
    const k = kit();
    clones(k.hub);
    wireLeads(k.hub);
    registerMachineSetup(k.tools);
    const ex = executors(k.hub);
    let nextThread = 0;

    type NodeHandle = {
      id: string;
      calls: SessionCall[];
      transcript: Uint8Array;
      folderTar: Uint8Array;
      restoredTranscripts: Map<string, Uint8Array>;
      restoredFolders: Map<string, Uint8Array>;
      /** Why its next `session_copy` calls fail, when they do. */
      copyFails?: string;
      /** Why its next `session_restore` calls fail, when they do. */
      restoreFails?: string;
      /** What its `session_copy` answers wait for. */
      copyAfter?: Promise<void>;
      disconnect(): void;
      reconnect(): Promise<void>;
    };

    const attachNode = async (id: string, linkId: number, transcript: Uint8Array, folderTar: Uint8Array): Promise<NodeHandle> => {
      const calls: SessionCall[] = [];
      const restoredTranscripts = new Map<string, Uint8Array>();
      const restoredFolders = new Map<string, Uint8Array>();
      let seq = 1;
      const root = `/home/me/${id}/fleetd/projects`;
      const event = (e: unknown) => ex.handleFrame(id, { t: "machine_event", seq: ++seq, at: AT, event: e as never });

      const answer = (call: SessionCall): SessionReplyFrame["result"] => {
        switch (call.op) {
          case "repo_scan":
            return { ok: { kind: "repos", cloneRoot: `/home/me/${id}/src`, repos: [], projectsRoot: root } };
          case "folder_make":
            return { ok: { kind: "folder", path: call.path } };
          case "repo_inspect":
            return { ok: { kind: "repo_facts", exists: true, isGit: false, workflowFiles: [] } };
          case "project_upsert":
            event({ type: "project_upserted", projectId: call.projectId, title: call.title, workspaceRoot: call.workspaceRoot, updatedAt: AT });
            return { ok: { kind: "done" } };
          case "launch": {
            const sessionId = call.sessionId ?? `th-${id}-${++nextThread}`;
            const summary = {
              sessionId,
              projectId: call.projectId,
              profile: call.profile ?? "default",
              model: call.model ?? "claude-sonnet-4-6",
              effort: call.effort ?? "medium",
              title: call.title ?? "Lead",
              status: "idle" as const,
              runtimeMode: call.runtimeMode,
              createdAt: AT,
              updatedAt: AT,
              lastProgressAt: AT,
            };
            event({ type: "session_updated", session: summary });
            return { ok: { kind: "launched", summary } };
          }
          case "session_copy": {
            if (handle.copyFails !== undefined) return { err: { code: "internal", message: handle.copyFails } };
            const bytes = handle.transcript;
            const sha = sha256Hex(bytes);
            if (call.sha256 === sha) return { ok: { kind: "session_copy", sessionId: call.sessionId, projectId: "p", cwd: root, sha256: sha, size: bytes.length, offset: 0, more: false, dataB64: "" } };
            return { ok: { kind: "session_copy", sessionId: call.sessionId, projectId: "p", cwd: root, sha256: sha, size: bytes.length, offset: 0, more: false, dataB64: Buffer.from(bytes).toString("base64") } };
          }
          case "session_restore": {
            if (handle.restoreFails !== undefined) return { err: { code: "internal", message: handle.restoreFails } };
            restoredTranscripts.set(call.sessionId, new Uint8Array(Buffer.from(call.dataB64, "base64")));
            return { ok: { kind: "done" } };
          }
          case "folder_copy": {
            const bytes = handle.folderTar;
            const sha = sha256Hex(bytes);
            if (call.sha256 === sha) return { ok: { kind: "folder_copy", projectId: call.projectId, sha256: sha, size: bytes.length, offset: 0, more: false, dataB64: "" } };
            return { ok: { kind: "folder_copy", projectId: call.projectId, sha256: sha, size: bytes.length, offset: 0, more: false, dataB64: Buffer.from(bytes).toString("base64") } };
          }
          case "folder_restore": {
            restoredFolders.set(call.path, new Uint8Array(Buffer.from(call.dataB64, "base64")));
            return { ok: { kind: "done" } };
          }
          case "skills_list":
            return { ok: { kind: "skills", skills: [{ name: "deploy", origin: "repo_claude", description: "Deploy", path: ".claude/skills/deploy/SKILL.md" }] } as never };
          case "list_files":
            return { ok: { kind: "files", paths: ["notes.md"], truncated: false } };
          case "default_branch":
            return { ok: { kind: "default_branch", branch: "main" } };
          default:
            return { ok: { kind: "done" } };
        }
      };

      const handle: NodeHandle = {
        id,
        calls,
        transcript,
        folderTar,
        restoredTranscripts,
        restoredFolders,
        disconnect() {
          ex.detach(id);
          (link(k.hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.delete(id);
          store(k.hub).machineSetStatus(id, "offline", AT);
          leads(k.hub).noteMachineOffline(id, k.clock.now());
        },
        async reconnect() {
          store(k.hub).machineUpsert({ machineId: id, name: id, nodeVersion: "1", status: "online", lastSeenAt: AT });
          leads(k.hub).noteMachineOnline(id);
          ex.attach(id, {
            linkId: ++linkId,
            send(frame) {
              if (frame.call.op !== "subscribe") calls.push(frame.call);
              const reply = () => ex.handleFrame(id, { t: "session_reply", id: frame.id, result: answer(frame.call) });
              if (frame.call.op === "session_copy" && handle.copyAfter) void handle.copyAfter.then(reply);
              else queueMicrotask(reply);
            },
          });
          await ex.awaitLive(id);
          (link(k.hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.set(id, new Set(ALL_CAPS));
          await stopOrphans(k.hub, id);
        },
      };

      store(k.hub).machineUpsert({ machineId: id, name: id, nodeVersion: "1", status: "online", lastSeenAt: AT });
      ex.attach(id, {
        linkId,
        send(frame) {
          if (frame.call.op !== "subscribe") calls.push(frame.call);
          const reply = () => ex.handleFrame(id, { t: "session_reply", id: frame.id, result: answer(frame.call) });
          if (frame.call.op === "session_copy" && handle.copyAfter) void handle.copyAfter.then(reply);
          else queueMicrotask(reply);
        },
      });
      await ex.awaitLive(id);
      event({ type: "snapshot", projects: [], sessions: [] });
      (link(k.hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.set(id, new Set(ALL_CAPS));
      return handle;
    };

    const transcript = new TextEncoder().encode('{"type":"user","message":"Remember secret word: mango"}\n{"type":"assistant","message":"Remembered mango."}\n');
    const folderTar = packTar([{ kind: "file", path: "notes.md", mode: 0o644, data: new TextEncoder().encode("project notes: mango\n") }]);
    // Register beta first to confirm deterministic alphabetical placement picks alpha anyway.
    const beta = await attachNode("beta", 2, new Uint8Array(), new Uint8Array());
    const alpha = await attachNode("alpha", 1, transcript, folderTar);
    return { ...k, alpha, beta };
  }

  test("creates bot without machineId, syncs transcript + no-repo folder, fails over after 2 min with single mid-move delivery, stays when alpha returns, and survives removing beta", async () => {
    const k = await setupTwoNodes();
    const admin = key("admin", { human: true });
    const prevToolRules = found.toolRules;
    const policyReads: string[] = [];
    found.toolRules = async (_hub, ref) => {
      if (!executors(k.hub).isConnected(ref.machineId)) throw new Error(`Machine ${ref.machineId} is offline.`);
      policyReads.push(ref.machineId);
      return { allow: [], deny: [] };
    };
    try {
      // 1. Create a no-repo bot without specifying machineId -> deterministic placement puts it on alpha.
      const added = await k.ok(admin, "project_add", { create: true, title: "Notes", gitInit: false });
      expect(added.machineId).toBe("alpha");
      const bot = { machineId: added.machineId as string, projectId: added.projectId as string };

      // Start lead on alpha and sync at turn end.
      const started = await leads(k.hub).start(bot);
      expect(k.alpha.calls.some((c) => c.op === "launch")).toBe(true);
      const leadRow1 = leads(k.hub).records.leadGet(bot)!;
      expect(threadMachineOf(leadRow1)).toBe("alpha");
      await syncAfterTurn(k.hub, bot, { machineId: "alpha", threadId: started.threadId });
      expect(readTranscriptCopy(k.hub, bot)?.length).toBeGreaterThan(0);
      expect(readFolderCopy(k.hub, bot)?.bytes.length).toBeGreaterThan(0);

      // 2. alpha goes offline; send a real chat message mid-outage (queued/held while alpha is offline).
      k.alpha.disconnect();
      const sentMidMove = await k.ok(admin, "chat_send", { projectRef: bot, text: "What was our secret word?", clientRequestId: "mid-1" });
      expect(sentMidMove.message.messageId).toBeTruthy();
      // Before 2 min grace expires: lead stays on alpha.
      k.clock.ms += LEAD_MOVE_AFTER_MS - 1_000;
      expect(await leads(k.hub).checkFailover()).toBe(0);
      expect(threadMachineOf(leads(k.hub).records.leadGet(bot)!)).toBe("alpha");

      // 3. Past 2 min: lead moves to beta with transcript restore, folder restore, and the held message delivered once.
      k.clock.ms += 1_000;
      k.beta.calls.length = 0;
      policyReads.length = 0;
      expect(await leads(k.hub).checkFailover()).toBe(1);
      const leadRow2 = leads(k.hub).records.leadGet(bot)!;
      expect(threadMachineOf(leadRow2)).toBe("beta");
      expect(leadRow2.threadId).not.toBe(started.threadId);

      // Target beta restored the folder and session before receiving the mid-move message once.
      expect(policyReads).toEqual(["beta"]);
      expect(k.beta.restoredTranscripts.size).toBe(1);
      expect(k.beta.restoredFolders.size).toBe(1);
      const launches = k.beta.calls.filter((c) => c.op === "launch");
      expect(launches).toHaveLength(1);
      const betaLaunch = launches[0] as Extract<SessionCall, { op: "launch" }>;
      expect(betaLaunch.restore).toBe(true);
      expect(betaLaunch.prompt).toStartWith(leadMovedPrompt({ noRepo: true }));
      expect(betaLaunch.prompt).toContain("with this conversation");
      expect(betaLaunch.prompt).not.toContain("Your working conversation isn't here");
      expect(betaLaunch.prompt).not.toContain("What was our secret word?");
      expect(betaLaunch.ahead).toBe(true);
      executors(k.hub).setRunnerReady("beta", true);
      await new Promise<void>(resolve => setImmediate(resolve));
      const sends = k.beta.calls.filter(call => call.op === "send");
      expect(sends).toHaveLength(1);
      expect(sends[0]!.text).toContain("What was our secret word?");
      // Mid-move message was released so it is never delivered a second time.
      expect(chat(k.hub).held(bot)).toEqual([]);

      // Moved lead hooks & session lookup: approvals relay, watchdog and chat_file/share_port target beta while alpha is offline.
      const hooks = projectHooks(k.hub);
      expect(await hooks.isLead({ machineId: "beta", projectId: bot.projectId }, leadRow2.threadId)).toBe(true);
      expect(await hooks.isLead(bot, leadRow2.threadId)).toBe(true);
      expect(sessionOf(k.hub, { agent: { kind: "lead" }, projectRef: bot, by: "lead" })).toEqual({
        machineId: "beta",
        threadId: leadRow2.threadId,
      });

      const app = approvals(k.hub);
      k.beta.calls.length = 0;
      await onThreadEvent(app, {
        seq: 1,
        at: AT,
        type: "thread.waiting",
        machineId: "beta",
        projectId: bot.projectId,
        threadId: leadRow2.threadId,
        summary: "waiting",
        data: { status: "waiting", permission: { requestId: "perm-bash", toolName: "Bash", summary: "ls", input: { command: "ls" } } },
      });
      expect(k.beta.calls.some((c) => c.op === "answer" && c.sessionId === leadRow2.threadId && c.requestId === "perm-bash")).toBe(true);

      // A prompt requiring human approval reads settings from canonical `bot`, files under `bot`, and delivers the answer to `beta`.
      setApprovals(k.hub.db.conn, bot, "ask");
      k.beta.calls.length = 0;
      await onThreadEvent(app, {
        seq: 2,
        at: AT,
        type: "thread.waiting",
        machineId: "beta",
        projectId: bot.projectId,
        threadId: leadRow2.threadId,
        summary: "waiting",
        data: {
          status: "waiting",
          permission: { requestId: "perm-visit", toolName: "WebFetch", summary: "Fetch example.com", input: { url: "https://example.com" } },
        },
      });
      const openCards = app.listQuiet({ states: ["open"], kind: "approval" });
      expect(openCards).toHaveLength(1);
      expect(openCards[0]!.projectRef).toEqual(bot);
      const approved = app.changeFrom(openCards[0]!.requestId, "open", (row) => {
        row.state = "approved";
        row.answeredAt = AT;
        row.answeredBy = "human:admin";
      });
      await answerPrompt(app, approved, undefined);
      expect(k.beta.calls.some((c) => c.op === "answer" && c.sessionId === leadRow2.threadId && c.requestId === "perm-visit")).toBe(true);
      // Approving allowed `example.com` on canonical `bot`, so a repeat visit on `beta` auto-allows with no new card.
      k.beta.calls.length = 0;
      await onThreadEvent(app, {
        seq: 3,
        at: AT,
        type: "thread.waiting",
        machineId: "beta",
        projectId: bot.projectId,
        threadId: leadRow2.threadId,
        summary: "waiting",
        data: {
          status: "waiting",
          permission: { requestId: "perm-visit-2", toolName: "WebFetch", summary: "Fetch example.com again", input: { url: "https://example.com" } },
        },
      });
      expect(k.beta.calls.some((c) => c.op === "answer" && c.sessionId === leadRow2.threadId && c.requestId === "perm-visit-2")).toBe(true);
      expect(app.listQuiet({ states: ["open"], kind: "approval" })).toHaveLength(0);

      // Approval checker, tasks/slots, browser, skills, project_files, and signed-out/start-retry all route to beta while alpha is offline.
      const betaCheckout = store(k.hub).checkoutGet(bot, "beta", "")!;
      await expect(app.gatedRun(bot, { argv: ["ls"], class: "irreversible", reason: "check", timeoutSec: 30 })).rejects.toThrow("alpha is offline");
      expect(app.listQuiet({ states: ["open"], kind: "approval" })).toHaveLength(0);

      // Checker launch checks beta's CAP_ISOLATED (not offline alpha's).
      const checkedLaunch = checkerLaunch(
        k.hub,
        bot,
        undefined,
        { mode: "checker", model: "claude-sonnet-4-6", effort: "low" } as never,
        reviewOf(
          { tool: "WebFetch", summary: "fetch", input: { url: "https://example.com" } },
          { person: { name: null }, personMessages: [], standing: [], reads: [], allowedSites: [], today: "2026-10-19" },
        ),
      );
      expect(typeof checkedLaunch).toBe("object");
      if (typeof checkedLaunch !== "string") expect(checkedLaunch.input.projectId).toBe(betaCheckout.nodeProjectId);

      // Tasks defaultBranch finds moved checkout via project_checkouts, and slots acquire/bind/observe on beta even when alpha disables agents.
      expect(await hubTaskPorts(k.hub).defaultBranch("beta", betaCheckout.workspaceRoot)).toBe("main");
      slots(k.hub).setRunsAgents("alpha", false);
      expect(slots(k.hub).acquire({ holder: "T99", projectRef: bot, machineId: "beta", priority: "work" })).toEqual({ granted: true });
      slots(k.hub).bind("T99", { machineId: "beta", threadId: "th-t99" });
      expect(slots(k.hub).agents(bot).running).toBe(1);
      slots(k.hub).observe("beta", "th-t99", false);
      expect(slots(k.hub).agents(bot).running).toBe(0);
      slots(k.hub).release("T99");
      slots(k.hub).setRunsAgents("alpha", true);

      // Browser runsOn, repoSkills, project_files, and failedStarts/signedOut all follow beta.
      expect(browserRunsOn(k.hub, { sessionId: "scr-1", projectRef: bot, threadId: leadRow2.threadId } as never)).toBe("beta");
      expect(await repoSkills(k.hub, bot)).toEqual([expect.objectContaining({ name: "deploy" })]);
      const filesOut = await k.ok(admin, "project_files", { machineId: bot.machineId, projectId: bot.projectId, query: "notes" });
      expect(filesOut.paths).toEqual(["notes.md"]);
      events(k.hub).append({
        at: AT,
        type: "thread.failed",
        machineId: "beta",
        projectId: betaCheckout.nodeProjectId,
        threadId: leadRow2.threadId,
        summary: "failed",
        data: { error: { class: "auth", message: "Not logged in · Please run /login" } },
      });
      expect(signedOut(k.hub, leadRow2)).toBe(true);
      events(k.hub).append({
        at: AT,
        type: "thread.failed",
        machineId: "beta",
        projectId: betaCheckout.nodeProjectId,
        threadId: leadRow2.threadId,
        summary: "failed",
        data: { error: { class: "sandbox", message: "sandbox did not start" } },
      });
      expect(failedStarts(k.hub, leadRow2)?.n).toBe(1);

      // Passing status + Activity recorded; NO fixed system chat message about the move (D1113).
      const moveEvents = events(k.hub).page(0, ["chat.activity"]).events;
      expect(moveEvents.some((e) => (e.data as { label?: string }).label === LEAD_MOVED_ACTIVITY)).toBe(true);
      const systemMessages = k.hub.db.conn
        .query<{ n: number }, [string, string]>(
          "SELECT COUNT(*) AS n FROM chat_messages WHERE machine_id = ? AND project_id = ? AND json_extract(data, '$.author') = 'system'",
        )
        .get(bot.machineId, bot.projectId);
      expect(systemMessages?.n).toBe(0);

      // 4. Bring alpha back: displaced thread is stopped on alpha, and lead stays on beta (no move-back).
      k.alpha.calls.length = 0;
      await k.alpha.reconnect();
      expect(k.alpha.calls.some((c) => c.op === "stop" && c.sessionId === started.threadId)).toBe(true);
      expect(await leads(k.hub).checkFailover()).toBe(0);
      expect(threadMachineOf(leads(k.hub).records.leadGet(bot)!)).toBe("beta");

      // 5. Remove beta (the machine currently running the lead!) without --force:
      // bot survives and lead immediately moves to alpha.
      const removed = await k.ok(admin, "machine_remove", { machineId: "beta" });
      expect(removed.machineId).toBe("beta");
      expect(store(k.hub).machineGet("beta")).toBeUndefined();
      expect(store(k.hub).projectGet(bot)).toBeDefined();
      expect(threadMachineOf(leads(k.hub).records.leadGet(bot)!)).toBe("alpha");

      // 6. Take the last remaining machine (alpha) offline: self-hosted waits plainly ("No machine is online").
      k.alpha.disconnect();
      const status = await k.ok(admin, "status_get", { projectRef: bot });
      expect(status.row).toMatchObject({ state: "blocked", blockedReason: "No machine is online" });
      // A message held for it says which machine, in its first sentence (what the chat shows).
      store(k.hub).machineUpsert({ ...store(k.hub).machineGet("alpha")!, name: "devbox" });
      expect(machineAway(k.hub, "alpha")).toStartWith("devbox isn't connected, so your message waits and goes in once it is.");
      expect(machineAway(k.hub, "gone")).toStartWith("No machine is online");
    } finally {
      found.toolRules = prevToolRules;
      k.hub.shutdown.abort();
    }
  });

  for (const model of ["gpt-6.3-astra", "claude-opus-5-6"]) for (const how of ["is offline", "is removed"]) test(`a lead on ${model} with no copy of its conversation whose machine ${how} is told so and gets the recent chat`, async () => {
    const k = await setupTwoNodes();
    const admin = key("admin", { human: true });
    const added = await k.ok(admin, "project_add", { create: true, title: "Notes", gitInit: false });
    const bot = { machineId: added.machineId as string, projectId: added.projectId as string };
    const area = leads(k.hub);
    const own = model.startsWith("claude");
    using profile = spyOn(area as unknown as { launchProfile: () => unknown }, "launchProfile").mockReturnValue({ name: "default", model, effort: "medium" });
    using _refusal = spyOn(area as unknown as { refusal: () => unknown }, "refusal").mockReturnValue(undefined);
    using _runtime = spyOn(area as unknown as { runtimeRefusal: () => unknown }, "runtimeRefusal").mockReturnValue(undefined);
    if (own) k.alpha.transcript = new Uint8Array();
    else {
      // The bot's lead was on Claude before: the copy kept then is not this conversation's.
      profile.mockReturnValueOnce({ name: "default", model: "claude-opus-5-6", effort: "medium" });
      const before = await area.start(bot);
      await syncAfterTurn(k.hub, bot, { machineId: "alpha", threadId: before.threadId });
      expect(readTranscriptCopy(k.hub, bot)?.length).toBeGreaterThan(0);
      k.hub.db.conn.run("DELETE FROM leads");
      k.alpha.calls.length = 0;
      k.clock.ms += 1_000;
    }
    const started = await area.start(bot);
    const thread = { machineId: "alpha", threadId: started.threadId };
    store(k.hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "idle", model, title: "Lead", headline: "", latestMessageTail: "", lastProgressAt: AT, stale: false, asOf: AT } });
    chat(k.hub).add(bot, { author: "human", text: "The code word is heron.", delivery: "turn" });
    chat(k.hub).add(bot, { author: "lead", text: "Noted: heron." });
    // Another provider's session isn't asked for a transcript at all.
    await syncAfterTurn(k.hub, bot, thread);
    expect(k.alpha.calls.some((c) => c.op === "session_copy")).toBe(own);

    if (how === "is removed") await k.ok(admin, "machine_remove", { machineId: "alpha" });
    else {
      k.alpha.disconnect();
      k.clock.ms += LEAD_MOVE_AFTER_MS;
      expect(await area.checkFailover()).toBe(1);
    }
    expect(k.beta.restoredTranscripts.size).toBe(0);
    const launch = k.beta.calls.find((c) => c.op === "launch") as Extract<SessionCall, { op: "launch" }>;
    expect(launch.restore).toBeFalsy();
    expect(launch.prompt).toStartWith(leadMovedPrompt({ noRepo: true, fresh: true }));
    expect(launch.prompt).toContain("Your working conversation isn't here");
    expect(launch.prompt).not.toContain("with this conversation");
    expect(launch.prompt.split("The code word is heron.")).toHaveLength(2);
    expect(launch.prompt).toContain("Noted: heron.");
  });

  for (const late of ["", ", nor with a copy of it that lands after the restart", ", nor when it restarted before the update and its start isn't among the events"]) test(`a restarted lead whose new conversation was never copied doesn't move with the one before${late}; the failed copy is logged with its cause`, async () => {
    const k = await setupTwoNodes();
    const admin = key("admin", { human: true });
    const added = await k.ok(admin, "project_add", { create: true, title: "Notes", gitInit: false });
    const bot = { machineId: added.machineId as string, projectId: added.projectId as string };
    const area = leads(k.hub);
    const before = await area.start(bot);
    await syncAfterTurn(k.hub, bot, { machineId: "alpha", threadId: before.threadId });
    expect(readTranscriptCopy(k.hub, bot)?.length).toBeGreaterThan(0);
    k.clock.ms += 1_000;
    const landing = Promise.withResolvers<void>();
    if (late.includes("lands")) k.alpha.copyAfter = landing.promise;
    k.alpha.transcript = new Uint8Array([...k.alpha.transcript, ...new TextEncoder().encode('{"type":"user","message":"And pear."}\n')]);
    const copied = late.includes("lands") ? syncAfterTurn(k.hub, bot, { machineId: "alpha", threadId: before.threadId }) : undefined;
    const started = await area.restart(bot);
    landing.resolve();
    await copied;
    if (late.includes("update")) {
      k.hub.db.conn.query("INSERT INTO lead_transcript_copies VALUES (?, ?, ?, 'alpha', 1, 1, '', 1)").run(bot.machineId, bot.projectId, before.threadId);
      k.hub.db.conn.run("DELETE FROM events WHERE type = 'lead.started'");
      settleCopies(k);
    }
    chat(k.hub).add(bot, { author: "human", text: "The code word is heron.", delivery: "turn" });
    chat(k.hub).add(bot, { author: "lead", text: "Noted: heron." });
    k.alpha.copyFails = "failed to read transcript";
    using info = spyOn(console, "info").mockImplementation(() => {});
    await syncAfterTurn(k.hub, bot, { machineId: "alpha", threadId: started.threadId });
    expect(info.mock.calls.flat().filter((line) => String(line).includes("transcript copy") && String(line).includes("failed to read transcript"))).toHaveLength(1);

    k.alpha.disconnect();
    k.clock.ms += LEAD_MOVE_AFTER_MS;
    expect(await area.checkFailover()).toBe(1);
    expect(k.beta.restoredTranscripts.size).toBe(0);
    const launch = k.beta.calls.find((c) => c.op === "launch") as Extract<SessionCall, { op: "launch" }>;
    expect(launch.restore).toBeFalsy();
    expect(launch.prompt).toStartWith(leadMovedPrompt({ noRepo: true, fresh: true }));
    expect(launch.prompt).toContain("Noted: heron.");
  });

  test("a lead that moved before the update without its copy, whose restore failed, doesn't get that copy at its next move", async () => {
    const k = await setupTwoNodes();
    const admin = key("admin", { human: true });
    const added = await k.ok(admin, "project_add", { create: true, title: "Notes", gitInit: false });
    const bot = { machineId: added.machineId as string, projectId: added.projectId as string };
    const area = leads(k.hub);
    const before = await area.start(bot);
    await syncAfterTurn(k.hub, bot, { machineId: "alpha", threadId: before.threadId });
    k.beta.restoreFails = "disk full";
    k.alpha.disconnect();
    k.clock.ms += LEAD_MOVE_AFTER_MS;
    using _warn = spyOn(console, "warn").mockImplementation(() => {});
    expect(await area.checkFailover()).toBe(1);
    expect((k.beta.calls.find((c) => c.op === "launch") as Extract<SessionCall, { op: "launch" }>).restore).toBeFalsy();
    // As before the update: the copy stayed, and its first message has a line of the move.
    k.hub.db.conn.query("INSERT INTO lead_transcript_copies VALUES (?, ?, ?, 'alpha', 1, 1, '', 1)").run(bot.machineId, bot.projectId, before.threadId);
    settleCopies(k);
    chat(k.hub).add(bot, { author: "human", text: "The code word is heron.", delivery: "turn" });
    chat(k.hub).add(bot, { author: "lead", text: "Noted: heron." });
    await k.alpha.reconnect();
    k.alpha.calls.length = 0;
    k.beta.disconnect();
    k.clock.ms += LEAD_MOVE_AFTER_MS;
    expect(await area.checkFailover()).toBe(1);
    const launch = k.alpha.calls.find((c) => c.op === "launch") as Extract<SessionCall, { op: "launch" }>;
    expect(launch.restore).toBeFalsy();
    expect(launch.prompt).toStartWith(leadMovedPrompt({ noRepo: true, fresh: true }));
    expect(launch.prompt).toContain("Noted: heron.");
  });

  for (const label of ["", ", moved before the workspace noted whose the copy is", ", the old computer's last copy landing after the move"]) test(`a lead that moved with its conversation moves again with it before its next turn is copied${label}`, async () => {
    const k = await setupTwoNodes();
    const admin = key("admin", { human: true });
    const added = await k.ok(admin, "project_add", { create: true, title: "Notes", gitInit: false });
    const bot = { machineId: added.machineId as string, projectId: added.projectId as string };
    const area = leads(k.hub);
    const started = await area.start(bot);
    const old = { machineId: "alpha", threadId: started.threadId };
    await syncAfterTurn(k.hub, bot, old);
    if (label.includes("landing")) {
      // Its next turn's copy is on its way while the lead moves, and is kept once it has.
      k.alpha.transcript = new Uint8Array([...k.alpha.transcript, ...new TextEncoder().encode('{"type":"user","message":"And pear."}\n')]);
      const landing = Promise.withResolvers<void>();
      k.alpha.copyAfter = landing.promise;
      const copied = syncAfterTurn(k.hub, bot, old);
      expect(await area.moveLead(bot, "beta", "no_agents", "alpha")).toBe(true);
      landing.resolve();
      await copied;
      expect(new TextDecoder().decode(readTranscriptCopy(k.hub, bot))).toContain("And pear.");
    } else {
      k.alpha.disconnect();
      k.clock.ms += LEAD_MOVE_AFTER_MS;
      expect(await area.checkFailover()).toBe(1);
      await k.alpha.reconnect();
    }
    if (label.includes("noted")) k.hub.db.conn.query("UPDATE lead_transcript_copies SET thread_id = ?, thread_machine = 'alpha'").run(started.threadId);
    // Idle for longer than events are kept: its start is no longer among them.
    k.clock.ms += 31 * 86_400_000;
    events(k.hub).append({ at: AT, type: "thread.completed", machineId: "beta", summary: "Another's turn" });
    expect(k.hub.db.conn.query("SELECT 1 FROM events WHERE type = 'lead.started'").get()).toBeNull();
    if (label.includes("noted")) settleCopies(k);
    k.alpha.calls.length = 0;
    k.beta.disconnect();
    k.clock.ms += LEAD_MOVE_AFTER_MS;
    expect(await area.checkFailover()).toBe(1);
    const launch = k.alpha.calls.find((c) => c.op === "launch") as Extract<SessionCall, { op: "launch" }>;
    expect(launch.restore).toBe(true);
    expect(launch.prompt).toStartWith(leadMovedPrompt({ noRepo: true }));
  });

  test("no model connected: the bot says so with Connect, and its held message goes in by itself once one is", async () => {
    const k = await setupTwoNodes();
    const admin = key("admin", { human: true });
    const prevToolRules = found.toolRules;
    found.toolRules = async () => ({ allow: [], deny: [] });
    const noModel = (id: string) =>
      store(k.hub).machineUpsert({ machineId: id, name: id, nodeVersion: "1", status: "degraded", degradedReason: "claude is not logged in", degradedCause: "claude_login", lastSeenAt: AT });
    try {
      // Both machines are online, but neither has a model (a fresh workspace): not "No machine is online".
      noModel("alpha");
      noModel("beta");
      const added = await k.ok(admin, "project_add", { machineId: "alpha", create: true, title: "Notes", gitInit: false });
      const bot = { machineId: added.machineId as string, projectId: added.projectId as string };
      expect(leads(k.hub).records.leadGet(bot)).toBeUndefined();
      k.alpha.calls.length = 0;
      const sent = await k.ok(admin, "chat_send", { projectRef: bot, text: "Look around", clientRequestId: "nm-1" });
      expect(sent.leadWaiting).toStartWith(`${CONNECT_MODEL}.`);
      expect(chat(k.hub).held(bot)).toHaveLength(1);
      expect(k.alpha.calls.some((c) => c.op === "launch")).toBe(false);
      const status = await k.ok(admin, "status_get", { projectRef: bot });
      expect(status.row).toMatchObject({ state: "blocked", blockedReason: CONNECT_MODEL, blockedFix: "connect_model" });

      // A model connects: the runner check answers logged in and the machine is online again. The held message goes
      // in by itself (machine.online sends every bot's held ones), never sent again by the person.
      store(k.hub).machineUpsert({ machineId: "alpha", name: "alpha", nodeVersion: "1", status: "online", lastSeenAt: AT });
      await sendHeld(k.hub, bot);
      expect(chat(k.hub).held(bot)).toEqual([]);
      const launch = k.alpha.calls.find((c) => c.op === "launch") as Extract<SessionCall, { op: "launch" }> | undefined;
      expect(launch?.prompt).toContain("Look around");
      const after = await k.ok(admin, "status_get", { projectRef: bot });
      expect(after.row.blockedReason).toBeUndefined();
      expect(after.row.blockedFix).toBeUndefined();
    } finally {
      found.toolRules = prevToolRules;
      k.hub.shutdown.abort();
    }
  });

  test("failed or refused moveLead never loops chat_send and never orphans the still-active lead", async () => {
    const k = await setupTwoNodes();
    const admin = key("admin", { human: true });
    try {
      const added = await k.ok(admin, "project_add", { create: true, title: "SafeMove", gitInit: false });
      const bot = { machineId: added.machineId as string, projectId: added.projectId as string };
      const started = await leads(k.hub).start(bot);

      // alpha goes offline past 2 min, but usageGate refuses beta -> chat_send returns waiting once (no recursion loop).
      k.alpha.disconnect();
      k.clock.ms += LEAD_MOVE_AFTER_MS + 1_000;
      const gateCalls: Array<string | undefined> = [];
      leadWiring(k.hub).hooks.usageGate = (_r, runMachine) => {
        gateCalls.push(runMachine);
        return runMachine === "beta" ? "usage limit on beta" : undefined;
      };
      const heldRes = await k.ok(admin, "chat_send", { projectRef: bot, text: "hello while refused", clientRequestId: "refused-1" });
      expect(heldRes.leadWaiting).toContain("usage limit on beta");
      expect(gateCalls.length).toBeLessThanOrEqual(3);
      // Usage pause on alpha alone does NOT refuse moving to healthy beta.
      leadWiring(k.hub).hooks.usageGate = (_r, runMachine) => (runMachine === "alpha" ? "usage limit on alpha" : undefined);
      expect(leads(k.hub).moveRefusal(bot, "beta")).toBeUndefined();

      // If launching on beta fails mid-move, alpha's still-active lead is NOT recorded in lead_orphans.
      leadWiring(k.hub).hooks.usageGate = undefined;
      const prevLaunch = leadWiring(k.hub).ports.launch;
      leadWiring(k.hub).ports.launch = async () => {
        throw new Error("simulated beta launch failure");
      };
      await expect(leads(k.hub).moveLead(bot, "beta", "offline")).rejects.toThrow("simulated beta launch failure");
      leadWiring(k.hub).ports.launch = prevLaunch;
      expect(leads(k.hub).records.orphansOn("alpha")).toEqual([]);
      k.alpha.calls.length = 0;
      await k.alpha.reconnect();
      expect(k.alpha.calls.some((c) => c.op === "stop" && c.sessionId === started.threadId)).toBe(false);
    } finally {
      k.hub.shutdown.abort();
    }
  });
});
