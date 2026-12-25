// A model provider's refusal only a person can end (no credit, a key refused, a sign-in ended) stops a bot, and
// everything that shows the bot says so from one fact: its chat, its dot, its row and its key's row in Settings. It
// clears by itself, and what it stopped goes on once. On 2026-12-24 a key ran out of credit in mid-work: the chat had
// one red message, while the panel said "In progress", the list no dot, and Settings a green check on the key.
import { afterEach, expect, test } from "bun:test";
import { chatState } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import type { Hub } from "../src/hub/api/hub.ts";
import { applyMachineEvent, newShellState, type StoredThread, transitionEvent } from "../src/hub/executor/shell_mapper.ts";
import { accountStop, stopLine, stopTest } from "../src/hub/leads/cut_off.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start as startLeads } from "../src/hub/leads/loops.ts";
import { queuePorts } from "../src/hub/leads/seams.ts";
import { wire } from "../src/hub/leads/wiring.ts";
import { link } from "../src/hub/link/server.ts";
import { statusRows } from "../src/hub/status/index.ts";
import { events } from "../src/hub/store/events.ts";
import { shortTitle } from "../src/hub/orders/cards.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { start as startUsage } from "../src/hub/usage/loops.ts";
import { CHECK_BACKOFF_MS, STOP_OVER_MS } from "../src/hub/usage/state.ts";
import { usage } from "../src/hub/usage/wire.ts";
import { endsStop } from "../../app/desktop/src/shared/chatActivity.ts";
import type { Task } from "../src/shared/contracts.ts";
import type { SessionSummary } from "../src/shared/sessions.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const MODEL = "claude-opus-5-5";
const CREDIT = "API Error: 400 Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
const OUT = { why: "credit", provider: "claude", line: "Claude key is out of credit" } as const;
const thread = { machineId: PROJECT.machineId, threadId: "lead" };
const [ola, ada, bo] = ["p_olaolaol", "p_adaadaad", "p_bobobobo"];

let done: (() => Promise<void>) | undefined;
afterEach(async () => {
  await done?.();
  done = undefined;
});

test("a stop is only what a person can end, in words a person knows", () => {
  const stop = (cls: string, message: string, account?: string, model = MODEL) => accountStop(cls, message, model, account);
  expect(stop("invalid_request", CREDIT, "hub")).toEqual(OUT);
  expect(stop("usage_limit", "insufficient_quota", "openai:hub", "gpt-6.3-astra")).toEqual({ why: "credit", provider: "openai", line: "OpenAI key is out of credit" });
  expect(stop("auth", "401 invalid x-api-key", "hub")).toEqual({ why: "key", provider: "claude", line: "Claude key was refused" });
  expect(stop("auth", "401 OAuth token has expired", ada)).toEqual({ why: "signed_out", provider: "claude", line: "Claude sign-in ended" });
  // A provider that doesn't answer, a rate, a plan's window, a request it won't take, and Google's free tier end by themselves.
  expect(stop("overloaded", "529 overloaded", "hub")).toBeUndefined();
  expect(stop("rate_limit", "429 rate limited", "hub")).toBeUndefined();
  expect(stop("usage_limit", "You're out of usage credits", ada)).toBeUndefined();
  expect(accountStop("usage_limit", CREDIT, MODEL, "hub", true)).toBeUndefined();
  expect(stop("invalid_request", "prompt is too long", "hub")).toBeUndefined();
  expect(stop("usage_limit", "You exceeded your current quota", "google:hub", "gemini-4-neon")).toBeUndefined();
  for (const said of [stopLine(OUT, true), stopTest(OUT)]) {
    expect(said).not.toMatch(/the lead|send your message again/iu);
    expect(said).toContain("Add credit");
  }
});

/** A bot whose lead runs on the workspace's Claude key, its node's sessions read as the hub reads them. */
async function rig(o: { account?: string; before?: (hub: Hub, at: string) => void } = {}) {
  const t = testHub();
  const { hub, clock } = t;
  done = async () => {
    hub.shutdown.abort();
    await Bun.sleep(10);
    t.done();
  };
  const account = o.account ?? "hub";
  const at = () => new Date(clock.ms).toISOString();
  store(hub).machineUpsert({ machineId: thread.machineId, name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: at() });
  for (const [id, role] of [[ola, "owner"], [ada, "admin"], [bo, "member"]] as const) {
    hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, ?, 0)").run(id, id, role);
  }
  const accounts = new ClaudeAccountStore(hub.db);
  const sealedOn = [{ machineId: thread.machineId, fingerprint: "ab12cd34" }];
  const passed = { at: at(), machineId: thread.machineId, ok: true } as const;
  // With the workspace's key set, a thread whose own login ended goes on there at once.
  if (account === "hub") accounts.putHubApi({ sealedOn, updatedAt: at(), lastTest: passed });
  accounts.putSubscription(account === "hub" ? ola : account, { sealedOn, connectedAt: at(), lastTest: passed });
  accounts.setThreadAccountKey(thread.machineId, thread.threadId, account);
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: thread.threadId, startedAt: at(), sessionGeneration: 1 });
  link(hub).can = () => true;
  link(hub).lacks = () => false;
  executors(hub).isConnected = () => true;
  executors(hub).call = async () => ({ kind: "done" }) as never;
  wire(hub);
  const sent: string[] = [];
  queuePorts(hub).send = async (target) => {
    sent.push(target.threadId);
    return { queued: false } as never;
  };
  const wakes = leads(hub).wakes as unknown as { flush: (r: typeof PROJECT, triggers: unknown[]) => Promise<void>; trigger: (...a: unknown[]) => void };
  const woken: unknown[] = [];
  wakes.trigger = (_r, trigger) => void woken.push(trigger);
  o.before?.(hub, at());
  startUsage(hub);
  startLeads(hub, { sleep: () => new Promise(() => {}) });

  const state = newShellState();
  const settled = async () => {
    for (let i = 0; i < 5; i++) {
      await Bun.sleep(5);
      await usage(hub).drain();
    }
  };
  /** A turn of `threadId`'s, as its node reports it. */
  const turn = async (runId: string, status: "running" | "completed" | "failed", failure?: { class: string; message: string }, threadId = thread.threadId) => {
    clock.ms += 1000;
    const session = { sessionId: threadId, projectId: PROJECT.projectId, title: "Shop", model: MODEL, effort: "low", runtimeMode: "full-access", createdAt: at(), updatedAt: at(), usageAccount: account,
      status: status === "completed" ? "idle" : status, latestRun: { id: runId, status, ordinal: Number(runId.slice(1)), ...(failure ? { failure } : {}) }, ...(status === "running" ? { activeRunId: runId } : {}) } as unknown as SessionSummary;
    const stored = new Map<string, StoredThread>();
    const applied = applyMachineEvent(state, clock.ms, { type: "session_updated", ...session }, { machineId: thread.machineId, now: at(), stored, baseline: false });
    for (const move of applied.transitions) events(hub).append(transitionEvent(move, state.threads.get(move.threadId)!, thread.machineId));
    await settled();
  };
  const tick = async (ms: number) => {
    clock.ms += ms;
    await usage(hub)["tick"]();
    await settled();
  };
  const see = () => {
    const c = chatState(hub, PROJECT);
    return { needsYou: c.needsYou, for: c.needsYouFor, stop: c.waitEndedNotice?.stop, row: statusRows(hub).find((r) => r.projectRef.projectId === PROJECT.projectId)! };
  };
  const said = () => events(hub).page(0).events.filter((e) => e.type === "chat.activity").map((e) => e.data as { label: string; stop?: unknown });
  await settled();
  return { hub, clock, accounts, turn, tick, see, said, sent, woken, settled, flush: (line: string) => wakes.flush(PROJECT, [{ kind: "line", line: "task", text: line }]) };
}

test("a key out of credit stops the bot everywhere at once, and it goes on by itself, once, when the provider takes the key again", async () => {
  // Another bot on the same key, with nothing to do.
  const idle = { ...PROJECT, projectId: "p2" };
  const { hub, accounts, turn, tick, see, said, sent, woken, flush, settled } = await rig({
    before: (h, at) => {
      store(h).projectsUpsertMany(PROJECT.machineId, [{ ...idle, title: "Idle", workspaceRoot: "/srv/idle", lastActivityAt: at, threads: { failed: 0, idle: 0, running: 0, waiting: 0 } } as never]);
      leads(h).records.leadPut({ projectRef: idle, threadId: "lead-2", startedAt: at, sessionGeneration: 1 });
      new ClaudeAccountStore(h.db).setThreadAccountKey(PROJECT.machineId, "lead-2", "hub");
    },
  });
  chat(hub).add(PROJECT, { author: "human", text: "Fix the header", delivery: "turn" });
  await turn("r1", "running");
  expect(see()).toMatchObject({ needsYou: false, stop: undefined });
  await turn("r1", "failed", { class: "invalid_request", message: CREDIT });

  // One fact: the chat's line, its dot (for those who can fix the workspace's key), its row and the key's row.
  expect(see()).toMatchObject({ needsYou: true, for: [ola, ada], stop: OUT, row: { state: "waiting_on_you", blockedReason: OUT.line } });
  expect(see().stop?.person).toBeUndefined();
  expect(see().row.usagePausedReason).toBeUndefined();
  expect(said()).toEqual([expect.objectContaining({ label: stopLine(OUT, true), stop: OUT })]);
  expect(accounts.hubApi()?.lastTest).toMatchObject({ ok: false, error: stopTest(OUT) });
  // The person writing again doesn't hide it: nothing they send ends it.
  chat(hub).add(PROJECT, { author: "human", text: "Hello?", delivery: "turn" });
  expect(see()).toMatchObject({ needsYou: true, stop: OUT });

  // The idle bot isn't stopped, and asks for nothing.
  expect(chatState(hub, idle)).toMatchObject({ needsYou: false });
  const row = statusRows(hub).find((r) => r.projectRef.projectId === idle.projectId);
  expect(row).toBeDefined();
  expect(row?.blockedReason).toBeUndefined();

  // An agent's result that comes meanwhile waits for the login with the lead.
  await flush("Cart is done");
  expect(woken).toEqual([]);

  // Refused again: still stopped, and the chat isn't told twice.
  await tick(CHECK_BACKOFF_MS[0]!);
  expect(sent).toEqual(["lead"]);
  await turn("r2", "running");
  await turn("r2", "failed", { class: "invalid_request", message: CREDIT });
  expect(see()).toMatchObject({ needsYou: true, stop: OUT });
  expect(said()).toHaveLength(1);

  // Taken again: the lead goes on in that turn alone, everything clears, and the result is told.
  await tick(CHECK_BACKOFF_MS[1]!);
  expect(sent).toEqual(["lead", "lead"]);
  await turn("r3", "running");
  await turn("r3", "completed");
  await settled();
  expect(see()).toMatchObject({ needsYou: false, stop: undefined });
  expect(see().row.blockedReason).toBeUndefined();
  expect(accounts.hubApi()?.lastTest?.ok).toBe(true);
  expect(woken).toEqual([{ kind: "line", line: "task", text: "Cart is done" }]);
  await tick(3_600_000);
  expect(sent).toEqual(["lead", "lead"]);
});

test("a long turn the provider took ends the stop while it still runs, and a passing Test tries at once", async () => {
  const { hub, turn, tick, see, sent, settled } = await rig();
  await turn("r1", "running");
  await turn("r1", "failed", { class: "invalid_request", message: CREDIT });
  // Its key's Test passed: tried now, not at the next look.
  await usage(hub).stopsAgain();
  await settled();
  expect(sent).toEqual(["lead"]);
  await turn("r2", "running");
  await tick(STOP_OVER_MS);
  expect(see()).toMatchObject({ needsYou: false, stop: undefined });
  expect(sent).toEqual(["lead"]);
});

test.each([["their first", ola], ["a second one", `${ola}.${"0123456789abcdef".repeat(2)}`]])("a person's own sign-in that ended is theirs alone to fix: %s", async (_which, account) => {
  const { accounts, turn, see } = await rig({ account });
  await turn("r1", "running");
  await turn("r1", "failed", { class: "auth", message: "401 OAuth token has expired" });
  expect(see()).toMatchObject({ needsYou: true, for: [ola], stop: { why: "signed_out", line: "Claude sign-in ended", person: ola } });
  expect(accounts.subscription(account)?.lastTest?.ok).toBe(false);
});

test("a question open to everyone while the bot is stopped doesn't make everyone able to end the stop", async () => {
  const { hub, turn, see } = await rig();
  chat(hub).add(PROJECT, { author: "human", text: "Fix the header", delivery: "turn" });
  chat(hub).add(PROJECT, { author: "lead", text: "Which logo should it use, the old one or the new one?", addressed: [] });
  await turn("r1", "running");
  await turn("r1", "failed", { class: "invalid_request", message: CREDIT });
  // The question is anyone's, so the dot is too; who ends the stop is said on the stop itself.
  const { needsYou, for: whom, stop } = see();
  expect([needsYou, whom]).toEqual([true, undefined]);
  expect([endsStop(stop, ola, true), endsStop(stop, bo, false)]).toEqual([true, false]);
  expect(endsStop({ ...stop!, person: bo }, ola, true)).toBe(false);
  expect(endsStop({ ...stop!, person: bo }, bo, false)).toBe(true);
});

test("a refusal of a person's own plan that is no stop is told as a failure, not lost as a pause", async () => {
  const { hub, turn, see } = await rig({ account: ola });
  await turn("r1", "running");
  await turn("r1", "failed", { class: "invalid_request", message: CREDIT });
  const ends = events(hub).page(0).events.filter((e) => e.type === "thread.failed" || e.type === "thread.usage_limited");
  expect(ends.map((e) => [e.type, (e.data as { error?: { message?: string } }).error?.message])).toEqual([["thread.failed", CREDIT]]);
  expect(see().stop).toBeUndefined();
});

test("a provider that doesn't answer stops nothing: no dot, no red line on the key", async () => {
  const { accounts, turn, see } = await rig();
  await turn("r1", "running");
  await turn("r1", "failed", { class: "overloaded", message: "529 overloaded" });
  expect(see()).toMatchObject({ needsYou: false, stop: undefined });
  expect(accounts.hubApi()?.lastTest?.ok).toBe(true);
});

test("a result held back by a stop is told after the hub restarted too", async () => {
  const { woken } = await rig({
    before: (hub, at) => {
      events(hub).append({ at, type: "thread.usage_limited", ...thread, projectId: PROJECT.projectId, summary: "refused", data: { runId: "r1", model: MODEL, usageClass: "usage_limit", stop: OUT, usageAccount: "hub" } });
      const ended = new Date(Date.parse(at) + 1000).toISOString();
      const task = { taskId: "", projectRef: PROJECT, workstreamId: "W1", title: "Cart", kind: "write", state: "done", createdAt: at, endedAt: ended, attempt: 1, result: { at: ended, tail: "Cart is done", state: "done" } } as unknown as Task;
      const { taskId } = TaskRecords.create(hub.db.conn, task);
      TaskRecords.put(hub.db.conn, { task: { ...task, taskId } } as never);
    },
  });
  expect(woken).toEqual([expect.objectContaining({ line: "task_result", workstreamId: "W1", text: expect.stringContaining("Cart is done") })]);
});

test("a bot's hello waits for nobody, nor does an answer; a question does", async () => {
  const { hub, see } = await rig();
  const lead = (text: string) => chat(hub).add(PROJECT, { author: "lead", text, addressed: [] });
  lead("Hi! I look after this shop. What should this bot do?");
  expect(see().needsYou).toBe(false);
  chat(hub).add(PROJECT, { author: "human", text: "Fix the header", delivery: "turn" });
  lead("The header is fixed and live.");
  expect(see().needsYou).toBe(false);
  lead("Which logo should it use, the old one or the new one?");
  expect(see().needsYou).toBe(true);
});

test("a bot's first words that ask one person by name wait on that person", async () => {
  const { hub, see } = await rig();
  chat(hub).add(PROJECT, { author: "lead", text: "Resize them on upload, or lazy-load them?", for: { personId: "p_dana", name: "Dana" }, addressed: [] });
  expect(see().needsYou).toBe(true);
});

test("an order's title is its whole first sentence", () => {
  const first = "Pressing Download .md on the CSV to Markdown page never saves a file in Safari on an iPhone";
  expect(shortTitle({ title: `${first}. It works in Chrome.` } as never)).toBe(first);
});
