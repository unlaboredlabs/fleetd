import { describe, expect, test } from "vitest";
import { chatItems, emptyChat, TRANSIENT_STATUS_MS, type ChatMessage } from "./desktop";
import { initial, keyOf, reduce, type State } from "./store";
import { chatWakeIn, transientStatusIn } from "./wake";

const REF = { machineId: "devbox", projectId: "shop" } as const;
const KEY = keyOf(REF);
const T0 = Date.parse("2026-12-10T10:00:00.000Z");

const msg = (seq: number, author: ChatMessage["author"], text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  messageId: `m${seq}`,
  projectRef: REF,
  seq,
  author,
  text,
  state: "final",
  createdAt: new Date(T0 + seq * 1_000).toISOString(),
  ...extra,
});

describe("mobile chat keeps only messages and open waits, and shows transient status", () => {
  test("a saved no-model notice gives way as soon as the lead starts", () => {
    const reason = "Connect a model to start.";
    const state = {
      ...initial({ phase: "live", hub: "http://127.0.0.1:4790", protocol: 1, version: "0.1.0" }),
      chats: { [KEY]: { ...emptyChat, messages: [msg(1, "human", "Hello")], leadWaiting: { m1: reason } } },
      chatStates: { [KEY]: { projectRef: REF, needsYou: false, leadWorking: false, lastSeq: 1, lastMessageAt: new Date(T0 + 1_000).toISOString() } },
    };
    expect(chatWakeIn(state, KEY, false, T0 + 2_000)).toEqual({ phase: "held", reason });
    state.chatStates[KEY]!.leadWorking = true;
    expect(chatWakeIn(state, KEY, false, T0 + 3_000)?.phase).toBe("thinking");
  });

  test("another person's reply leaves an earlier payer wait visible until that message goes through", () => {
    const payerWait = "Waiting for Bo's Google account: at its limit until Wed 15:55 UTC.";
    const messages = [msg(1, "human", "Bo's question", { delivery: "queued", payerWait }), msg(2, "human", "Ada's question", { delivery: "turn" })];
    const state = {
      ...initial({ phase: "live", hub: "http://127.0.0.1:4790", protocol: 1, version: "0.1.0" }),
      chats: { [KEY]: { ...emptyChat, messages } },
    };
    expect(chatWakeIn(state, KEY, false, T0 + 2_000)).toEqual({ phase: "received" });
    messages.push(msg(3, "lead", "Hello Ada"));
    expect(chatWakeIn(state, KEY, false, T0 + 3_000)).toEqual({ phase: "held", reason: payerWait });
    messages[0] = msg(1, "human", "Bo's question", { delivery: "turn" });
    expect(chatWakeIn(state, KEY, false, T0 + 4_000)).toBeUndefined();
  });

  test("chatItems keeps messages and open approval/secret/1Password cards while hiding legacy system lines and settled cards", () => {
    const list = [
      msg(1, "human", "Deploy?"),
      msg(2, "system", "The lead restarted on devbox."),
      msg(3, "lead", "Need approval", { item: { requestId: "Q1", kind: "command_approval", machineId: "devbox", state: "open" } }),
      msg(4, "lead", "Need key", { item: { requestId: "Q2", kind: "secret_request", name: "STRIPE_KEY", sink: "env:STRIPE_KEY", state: "open", text: "STRIPE_KEY" } }),
      msg(5, "lead", "Old approval", { item: { requestId: "Q0", kind: "command_approval", machineId: "devbox", state: "approved" } }),
      msg(6, "lead", "Import", { vaultImport: { proposalId: "I1", scope: "hub", state: "open", why: "2 logins", items: [] } }),
      msg(7, "system", "Needs admin OK", { remembered: { scope: "project", text: "Skip checks", hold: "waiting" } }),
      msg(8, "system", "Remembered: Use pnpm.", { remembered: { scope: "project", text: "Use pnpm." } }),
    ];
    const items = chatItems({ ...emptyChat, messages: list }, []);
    expect(items.map((i) => i.id)).toEqual(["m1", "m3", "m4", "m6", "m7"]);
  });

  test("store handles chat.activity live events, sets waitEnded on endsWait, and does not bump lastSeq for hidden system chat.message", () => {
    let s: State = {
      ...initial({ phase: "live", hub: "http://127.0.0.1:4790", protocol: 1, version: "0.1.0" }),
      chats: { [KEY]: { ...emptyChat, messages: [msg(1, "human", "Hello?")] } },
      chatStates: { [KEY]: { projectRef: REF, needsYou: false, leadWorking: false, lastSeq: 1, lastMessageAt: new Date(T0 + 1_000).toISOString() } },
    };

    // Before endsWait, the person's ask is waiting.
    expect(chatWakeIn(s, KEY, false, T0 + 2_000)).toEqual({ phase: "received" });

    // Live chat.activity with endsWait: true populates transient status and ends the wait.
    s = reduce(s, {
      t: "frame",
      nowMs: T0 + 3_000,
      frame: {
        t: "event",
        event: {
          seq: 10,
          at: new Date(T0 + 3_000).toISOString(),
          type: "chat.activity",
          machineId: REF.machineId,
          projectId: REF.projectId,
          summary: "Nothing was running.",
          data: { projectRef: REF, kind: "stop", label: "Nothing was running.", endsWait: true },
        },
      },
    });
    expect(transientStatusIn(s, KEY, T0 + 3_500)?.label).toBe("Nothing was running.");
    expect(transientStatusIn(s, KEY, T0 + 3_000 + TRANSIENT_STATUS_MS)).toBeUndefined();
    expect(chatWakeIn(s, KEY, false, T0 + 3_500)).toBeUndefined();

    // Hidden legacy system chat.message must not bump lastSeq.
    s = reduce(s, {
      t: "frame",
      nowMs: T0 + 4_000,
      frame: {
        t: "event",
        event: {
          seq: 11,
          at: new Date(T0 + 4_000).toISOString(),
          type: "chat.message",
          machineId: REF.machineId,
          projectId: REF.projectId,
          summary: "Remembered",
          data: { projectRef: REF, messageId: "m2", seq: 2, author: "system", state: "final", message: msg(2, "system", "Remembered: Use pnpm.", { remembered: { scope: "project", text: "Use pnpm." } }) },
        },
      },
    });
    expect(s.chatStates[KEY]?.lastSeq).toBe(1);
  });

  test("persisted waitEndedNotice in snapshot stays visible on mobile after reconnect/reopen until superseded", () => {
    const failAt = new Date(T0 + 5_000).toISOString();
    const s = reduce(
      {
        ...initial({ phase: "live", hub: "http://127.0.0.1:4790", protocol: 1, version: "0.1.0" }),
        chats: { [KEY]: { ...emptyChat, messages: [msg(1, "human", "Ship it?")] } },
      },
      {
        t: "frame",
        nowMs: T0 + 60_000,
        frame: {
          t: "snapshot",
          snapshot: {
            cursor: 50,
            machines: [],
            projects: [],
            attention: [],
            chats: [
              {
                projectRef: REF,
                needsYou: false,
                leadWorking: false,
                lastSeq: 1,
                lastMessageAt: new Date(T0 + 1_000).toISOString(),
                waitEndedAt: failAt,
                waitEndedNotice: { label: "Sign in to Claude again in Settings › AI.", tone: "danger", at: failAt },
              },
            ],
          },
        },
      },
    );
    expect(s.chatActivity).toBeUndefined();
    expect(transientStatusIn(s, KEY, T0 + 3_600_000)).toMatchObject({
      label: "Sign in to Claude again in Settings › AI.",
      tone: "danger",
      endsWait: true,
    });
    expect(chatWakeIn(s, KEY, false, T0 + 60_000)).toBeUndefined();
  });
});
