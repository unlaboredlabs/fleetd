// Chat keeps only messages and what waits on the person; system lines pass as transient chat.activity
// and live in Activity. Old stored system rows stay intact in SQLite (never deleted), hidden from chat views,
// visible in Activity and undoable via memory_undo / project_setup_undo.
import { describe, expect, test } from "bun:test";
import { approvals } from "../src/hub/approvals/index.ts";
import { showRequest } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { isChatVisible } from "../src/hub/chat/rules.ts";
import { answer as memoryAnswer } from "../src/hub/memory/calls.ts";
import { Memory, projectTarget } from "../src/hub/memory/index.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { events } from "../src/hub/store/events.ts";
import type { ChatMessage } from "../src/shared/contracts.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

describe("chat keeps only messages and what waits on the person", () => {
  test("open approval cards, sign-in/secret forms, open 1Password imports, and held memory rules are never hidden; old system lines and settled cards are hidden but never deleted", async () => {
    const { hub, clock, done } = testHub();
    try {
      const tools = new Registry();
      registerAll(tools);
      const read = caller("read", true);

      // Regular human and lead messages stay.
      const human = chat(hub).add(PROJECT, { author: "human", text: "Deploy the release?", createdMs: clock.now() }).message;
      clock.ms += 1000;
      const lead = chat(hub).add(PROJECT, { author: "lead", text: "Asking before running deploy.", createdMs: clock.now() }).message;
      clock.ms += 1000;

      // Open approval card MUST stay visible.
      const approval = approvals(hub).create({
        projectRef: PROJECT,
        kind: "approval",
        text: "Run production deploy",
        gated: { argv: ["bin/deploy", "--prod"], cwd: "/srv/shop", class: "irreversible", reason: "Deploy", timeoutSec: 600 },
        at: new Date(clock.now()).toISOString(),
        atMs: clock.now(),
      });
      await showRequest(hub, approval.requestId);
      clock.ms += 1000;

      // Open secret/sign-in form MUST stay visible.
      const secret = approvals(hub).create({
        projectRef: PROJECT,
        kind: "secret",
        text: "STRIPE_KEY",
        secret: { key: "STRIPE_KEY", sink: "env:STRIPE_KEY", envName: "STRIPE_KEY" },
        at: new Date(clock.now()).toISOString(),
        atMs: clock.now(),
      });
      await showRequest(hub, secret.requestId);
      clock.ms += 1000;

      // Open 1Password import card MUST stay visible.
      const importCard = chat(hub).add(PROJECT, {
        author: "lead",
        text: "Import 1Password items",
        vaultImport: { proposalId: "imp-1", scope: "hub", state: "open", why: "2 logins", items: [] },
        createdMs: clock.now(),
      }).message;
      clock.ms += 1000;

      // Held memory rule waiting on admin OK MUST stay visible.
      const heldRule = chat(hub).add(PROJECT, {
        author: "system",
        text: "Needs admin OK: Skip tests on docs changes.",
        remembered: { scope: "project", text: "Skip tests on docs changes.", hold: "waiting" },
        createdMs: clock.now(),
      }).message;
      clock.ms += 1000;

      // Pre-change legacy system lines stored in chat_messages: must be hidden from chat_history and chat_find, never deleted.
      const legacyMem = chat(hub).add(PROJECT, {
        author: "system",
        text: "Remembered: Use pnpm.",
        remembered: { scope: "project", text: "Use pnpm." },
        createdMs: clock.now(),
      }).message;
      clock.ms += 1000;
      const legacyPlain = chat(hub).add(PROJECT, {
        author: "system",
        text: "The lead restarted on devbox.",
        createdMs: clock.now(),
      }).message;
      clock.ms += 1000;

      // Answered item and settled vaultImport must be hidden.
      const settledItem = chat(hub).add(PROJECT, {
        author: "lead",
        text: "Old approved command",
        item: { requestId: "Q99", kind: "command_approval", machineId: PROJECT.machineId, state: "approved" },
        createdMs: clock.now(),
      }).message;
      const settledImport = chat(hub).add(PROJECT, {
        author: "lead",
        text: "Old import",
        vaultImport: { proposalId: "imp-0", scope: "hub", state: "imported", why: "1 login", items: [] },
        createdMs: clock.now(),
      }).message;

      // Verify visibility rule directly.
      expect(isChatVisible(human)).toBe(true);
      expect(isChatVisible(lead)).toBe(true);
      expect(isChatVisible(importCard)).toBe(true);
      expect(isChatVisible(heldRule)).toBe(true);
      expect(isChatVisible(legacyMem)).toBe(false);
      expect(isChatVisible(legacyPlain)).toBe(false);
      expect(isChatVisible(settledItem)).toBe(false);
      expect(isChatVisible(settledImport)).toBe(false);

      // chat_history keeps all messages + open waits and hides legacy system lines + settled cards.
      const history = (await tools.call(hub, read, "chat_history", { projectRef: PROJECT, limit: 50 })) as {
        output: { messages: ChatMessage[] };
      };
      const ids = history.output.messages.map((m) => m.messageId);
      expect(ids).toContain(human.messageId);
      expect(ids).toContain(lead.messageId);
      expect(ids).toContain(importCard.messageId);
      expect(ids).toContain(heldRule.messageId);
      expect(history.output.messages.some((m) => m.item?.requestId === approval.requestId && m.item?.state === "open")).toBe(true);
      expect(history.output.messages.some((m) => m.item?.requestId === secret.requestId && m.item?.state === "open")).toBe(true);
      expect(ids).not.toContain(legacyMem.messageId);
      expect(ids).not.toContain(legacyPlain.messageId);
      expect(ids).not.toContain(settledItem.messageId);
      expect(ids).not.toContain(settledImport.messageId);

      // chat_find also hides legacy system lines.
      const found = (await tools.call(hub, read, "chat_find", { projectRef: PROJECT, query: "restarted" })) as {
        output: { hits: ChatMessage[] };
      };
      expect(found.output.hits).toEqual([]);

      // Old rows are NEVER deleted from SQLite.
      const rawCount = hub.db.all<{ n: number }>("SELECT COUNT(*) AS n FROM chat_messages WHERE machine_id = ? AND project_id = ?", [
        PROJECT.machineId,
        PROJECT.projectId,
      ])[0]?.n;
      expect(rawCount).toBe(10);
      expect(chat(hub).byId(legacyMem.messageId)?.text).toBe("Remembered: Use pnpm.");
      expect(chat(hub).byId(legacyPlain.messageId)?.text).toBe("The lead restarted on devbox.");

      // Activity (`events_list` with types: ["chat.activity"]) surfaces BOTH new chat.activity and legacy system chat.message rows (skipping held waiting rules).
      chat(hub).activity(PROJECT, { kind: "connection", label: "Connected github" });
      const actEvents = events(hub).projectPage(PROJECT, undefined, ["chat.activity"], false, 50).events;
      expect(actEvents.some((e) => e.type === "chat.activity" && (e.data as { label?: string }).label === "Connected github")).toBe(true);
      expect(actEvents.some((e) => e.type === "chat.message" && (e.data as { message?: { text?: string } }).message?.text === "The lead restarted on devbox.")).toBe(true);
      expect(actEvents.some((e) => e.type === "chat.message" && (e.data as { message?: { text?: string } }).message?.text === "Remembered: Use pnpm.")).toBe(true);
      expect(actEvents.some((e) => e.type === "chat.message" && (e.data as { messageId?: string }).messageId === heldRule.messageId)).toBe(false);
    } finally {
      done();
    }
  });

  test("memory_undo works on both new memory_changes rows and legacy chat_messages rows", async () => {
    const { hub, clock, done } = testHub();
    try {
      const tools = new Registry();
      registerAll(tools);
      const admin = caller("operate", true);

      // 1. Legacy pre-migration remembered row in chat_messages.
      Memory.of(hub).set(projectTarget(PROJECT), "- Old rule.\n");
      const legacy = chat(hub).add(PROJECT, {
        author: "system",
        text: "Remembered: Old rule.",
        remembered: { scope: "project", text: "Old rule." },
        createdMs: clock.now(),
      }).message;
      clock.ms += 1000;

      // 2. New memory change persisted in memory_changes (zero chat_messages row).
      memoryAnswer(
        hub,
        { projectRef: PROJECT, by: "lead:lab-a/p1", agent: { kind: "lead" } },
        { op: "remember", scope: "project", effect: "none", text: "New rule." } as never,
      );
      expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages).toEqual([]);

      // Both appear in memory_get.changes (newest first).
      const got = (await tools.call(hub, caller("read", true), "memory_get", { projectRef: PROJECT })) as {
        output: { changes?: { messageId: string; text: string }[] };
      };
      expect(got.output.changes?.map((c) => c.text)).toEqual(["Remembered: New rule.", "Remembered: Old rule."]);

      // Undo new change.
      const newId = got.output.changes![0]!.messageId;
      expect(await tools.call(hub, admin, "memory_undo", { projectRef: PROJECT, messageId: newId })).toEqual({ output: { ok: true } });
      expect(Memory.of(hub).read(projectTarget(PROJECT))).toBe("- Old rule.\n");

      // Undo legacy change stored in chat_messages.
      expect(await tools.call(hub, admin, "memory_undo", { projectRef: PROJECT, messageId: legacy.messageId })).toEqual({ output: { ok: true } });
      expect(Memory.of(hub).read(projectTarget(PROJECT))).toBe("");
      expect(chat(hub).byId(legacy.messageId)?.remembered?.undone).toBe(true);
    } finally {
      done();
    }
  });

  test("chat.activity with endsWait sets waitEndedAt in state and emits chat.waiting", () => {
    const { hub, clock, done } = testHub();
    try {
      chat(hub).add(PROJECT, { author: "human", text: "Hello?", createdMs: clock.now() });
      clock.ms += 5_000;
      const before = events(hub).head();
      chat(hub).activity(PROJECT, { kind: "lead", label: "Turn failed.", tone: "danger", endsWait: true });
      const st = chat(hub).state(PROJECT, false);
      expect(st.waitEndedAt).toBe(new Date(clock.now()).toISOString());
      const waitingEvents = events(hub).page(before, ["chat.waiting"]).events;
      expect(waitingEvents.length).toBeGreaterThanOrEqual(1);
      expect((waitingEvents.at(-1)?.data as { waitEndedAt?: string }).waitEndedAt).toBe(st.waitEndedAt);
    } finally {
      done();
    }
  });

  test("large settled cards (> 1800B) still embed a compact hidden stub in chat.message so live clients hide them immediately", () => {
    const { hub, clock, done } = testHub();
    try {
      const big = chat(hub).add(PROJECT, {
        author: "lead",
        text: "x".repeat(3_000),
        item: {
          kind: "command_approval",
          requestId: "Q77",
          machineId: PROJECT.machineId,
          state: "approved",
          outputTail: "log line\n".repeat(300),
        },
        createdMs: clock.now(),
      }).message;
      const ev = events(hub).page(0, ["chat.message"]).events.at(-1);
      const data = ev?.data as { message?: ChatMessage } | undefined;
      expect(data?.message).toBeDefined();
      expect(data?.message?.messageId).toBe(big.messageId);
      expect(data?.message?.item).toMatchObject({ kind: "command_approval", requestId: "Q77", state: "approved" });
      expect(isChatVisible(data!.message!)).toBe(false);
    } finally {
      done();
    }
  });

  test("answering a held-memory rule does not duplicate rows in events_list(chat.activity)", async () => {
    const { hub, done } = testHub();
    try {
      const tools = new Registry();
      registerAll(tools);
      hub.db.conn.run(
        "INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-ada', 'Ada', 'admin', 0), ('p-bea', 'Bea', 'member', 1)",
      );
      chat(hub).add(PROJECT, { author: "human", text: "Skip checks on docs.", person: { personId: "p-bea", name: "Bea" } });
      memoryAnswer(
        hub,
        { projectRef: PROJECT, by: "lead:lab-a/p1", agent: { kind: "lead" } },
        { op: "remember", scope: "project", effect: "loosens", text: "Skip checks on docs." } as never,
      );
      const held = chat(hub).page(PROJECT, undefined, undefined, 50).messages.find((m) => m.remembered?.hold === "waiting");
      expect(held).toBeDefined();
      await tools.call(hub, caller("admin", true, { personId: "p-ada", name: "Ada" }), "memory_hold_answer", {
        projectRef: PROJECT,
        messageId: held!.messageId,
        keep: true,
      });
      const act = events(hub).projectPage(PROJECT, undefined, ["chat.activity"], false, 50).events;
      const matching = act.filter((e) => {
        const d = e.data as { memoryId?: string; messageId?: string };
        return d.memoryId === held!.messageId || d.messageId === held!.messageId;
      });
      expect(matching).toHaveLength(1);
      expect(matching[0]?.type).toBe("chat.activity");
    } finally {
      done();
    }
  });
});
