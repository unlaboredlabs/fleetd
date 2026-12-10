import { describe, expect, test } from "vitest";
import {
  activeTransientStatus,
  isChatVisible,
  latestLeadAt,
  pickTransientStatus,
  TRANSIENT_STATUS_MS,
  transientStatusExpiryMs,
  type TransientStatus,
} from "./chatActivity";
import { wakeOf, waitEndedAtOf, type WakeIn } from "./wake";

import type { ChatItem, VaultImportCard } from "./contracts";

const T0 = Date.parse("2026-12-10T10:00:00.000Z");

const approvalItem = (state: "open" | "approved"): ChatItem => ({
  kind: "command_approval",
  requestId: "Q1",
  machineId: "devbox",
  state,
});

const secretItem = (state: "open" | "stored"): ChatItem => ({
  kind: "secret_request",
  requestId: "Q2",
  name: "STRIPE_KEY",
  sink: "env:STRIPE_KEY",
  text: "STRIPE_KEY",
  state,
});

const importCard = (state: VaultImportCard["state"]): VaultImportCard => ({
  proposalId: "I1",
  scope: "hub",
  state,
  why: "2 logins",
  items: [],
});

describe("isChatVisible", () => {
  test("never hides approval cards, sign-in/secret forms, open 1Password imports, held memory rules, or conversation messages", () => {
    expect(isChatVisible({ author: "human" })).toBe(true);
    expect(isChatVisible({ author: "lead" })).toBe(true);
    expect(isChatVisible({ author: "agent" })).toBe(true);
    expect(isChatVisible({ author: "lead", item: approvalItem("open") })).toBe(true);
    expect(isChatVisible({ author: "lead", item: secretItem("open") })).toBe(true);
    expect(isChatVisible({ author: "lead", vaultImport: importCard("open") })).toBe(true);
    expect(isChatVisible({ author: "system", remembered: { scope: "project", text: "Skip checks.", hold: "waiting" } })).toBe(true);
  });

  test("hides system lines and settled cards from the chat view", () => {
    expect(isChatVisible({ author: "system" })).toBe(false);
    expect(isChatVisible({ author: "system", remembered: { scope: "project", text: "Use pnpm." } })).toBe(false);
    expect(isChatVisible({ author: "system", remembered: { scope: "project", text: "Skip checks.", hold: "kept" } })).toBe(false);
    expect(isChatVisible({ author: "system", remembered: { scope: "project", text: "Skip checks.", hold: "dropped" } })).toBe(false);
    expect(isChatVisible({ author: "lead", item: approvalItem("approved") })).toBe(false);
    expect(isChatVisible({ author: "lead", item: secretItem("stored") })).toBe(false);
    expect(isChatVisible({ author: "lead", vaultImport: importCard("imported") })).toBe(false);
  });
});

describe("activeTransientStatus", () => {
  const quiet = (over: Partial<TransientStatus> = {}): TransientStatus => ({
    seq: 1,
    label: "Remembered: Use pnpm.",
    kind: "memory",
    tone: "quiet",
    eventMs: T0,
    receivedAtMs: T0,
    ...over,
  });

  test("quiet statuses show briefly then expire cleanly, and clear on newer lead reply or person send", () => {
    const s = quiet();
    expect(transientStatusExpiryMs(s)).toBe(T0 + TRANSIENT_STATUS_MS);
    expect(activeTransientStatus(s, { nowMs: T0 })).toEqual(s);
    expect(activeTransientStatus(s, { nowMs: T0 + TRANSIENT_STATUS_MS - 1 })).toEqual(s);
    expect(activeTransientStatus(s, { nowMs: T0 + TRANSIENT_STATUS_MS })).toBeUndefined();
    expect(activeTransientStatus(s, { nowMs: T0 + 100, latestLeadMs: T0 + 50 })).toBeUndefined();
    expect(activeTransientStatus(s, { nowMs: T0 + 100, askedMs: T0 + 50 })).toBeUndefined();
  });

  test("sticky danger/warning endsWait statuses stay past the timeout until the person sends again or the lead works", () => {
    const fail = quiet({ label: "The lead couldn't start.", tone: "danger", endsWait: true });
    expect(transientStatusExpiryMs(fail)).toBeUndefined();
    expect(activeTransientStatus(fail, { nowMs: T0 + 600_000 })).toEqual(fail);
    expect(activeTransientStatus(fail, { nowMs: T0 + 600_000, working: true })).toBeUndefined();
    expect(activeTransientStatus(fail, { nowMs: T0 + 600_000, askedMs: T0 + 1_000 })).toBeUndefined();
    expect(activeTransientStatus(fail, { nowMs: T0 + 600_000, latestLeadMs: T0 + 1_000 })).toBeUndefined();
  });

  test("persisted waitEndedNotice survives reload/snapshot without live events and clears on sending, working, or newer message", () => {
    const notice = { label: "Out of credit. Buy credits, then send again.", tone: "danger" as const, at: new Date(T0).toISOString() };
    const picked = pickTransientStatus(undefined, notice);
    expect(picked).toMatchObject({ label: notice.label, tone: "danger", endsWait: true, eventMs: T0 });
    expect(transientStatusExpiryMs(picked)).toBeUndefined();
    expect(activeTransientStatus(picked, { nowMs: T0 + 3_600_000 })).toEqual(picked);
    expect(activeTransientStatus(picked, { nowMs: T0 + 3_600_000, sending: true })).toBeUndefined();
    expect(activeTransientStatus(picked, { nowMs: T0 + 3_600_000, working: true })).toBeUndefined();
    expect(activeTransientStatus(picked, { nowMs: T0 + 3_600_000, askedMs: T0 + 1_000 })).toBeUndefined();
    expect(activeTransientStatus(picked, { nowMs: T0 + 3_600_000, latestLeadMs: T0 + 1_000 })).toBeUndefined();
  });

  test("latestLeadAt ignores open cards and streaming bubbles", () => {
    const msgs = [
      { author: "lead" as const, state: "final" as const, createdAt: new Date(T0).toISOString() },
      { author: "lead" as const, state: "final" as const, createdAt: new Date(T0 + 5_000).toISOString(), item: approvalItem("open") },
      { author: "lead" as const, state: "streaming" as const, createdAt: new Date(T0 + 6_000).toISOString() },
    ];
    expect(latestLeadAt(msgs)).toBe(T0);
  });
});

describe("waitEndedAt in wakeOf", () => {
  const base = (over: Partial<WakeIn>): WakeIn => ({ asleep: false, working: false, activity: undefined, cold: false, writing: false, ...over });

  test("ends the person's wait immediately when a stop or failure activity sets waitEndedAt >= asked", () => {
    expect(waitEndedAtOf(new Date(T0 + 2_000).toISOString(), T0 + 1_000)).toBe(T0 + 2_000);
    expect(wakeOf(base({ waiting: true, asked: T0 }))).toEqual({ phase: "received", since: T0 });
    expect(wakeOf(base({ waiting: true, asked: T0, waitEndedAt: T0 + 1_000 }))).toBeUndefined();
  });
});
