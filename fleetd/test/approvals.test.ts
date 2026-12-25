// Ports the core of crates/fleetd/src/hub/approvals/tests.rs against fakes: no node, no live hub.
import { expect, test } from "bun:test";
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { type ApprovalCaller, Approvals, approvals, type GatedRunInput } from "../src/hub/approvals/index.ts";
import { chatItem, requestOutcome, wakeLine } from "../src/hub/approvals/outcome.ts";
import { checksDone, CONFIRM_TOOL, onThreadEvent, reconcilePending } from "../src/hub/approvals/permissions.ts";
import {
  type ApprovalHooks,
  defaultHooks,
  type GatedOutcome,
  NodeCommandError,
  type PendingPermission,
  type PermissionDecision,
  type SecretOutcome,
} from "../src/hub/approvals/ports.ts";
import { claimPurchase, openPurchase, openSecureInput, personOnly, purchaseFilled } from "../src/hub/approvals/purchases.ts";
import { Requests } from "../src/hub/approvals/store.ts";
import { store as storeFile } from "../src/hub/intake/attachments.ts";
import { start as startIntake } from "../src/hub/intake/loops.ts";
import { leadBy } from "../src/hub/lead_calls/index.ts";
import { itemLine } from "../src/hub/leads/recap.ts";
import { mcpServers } from "../src/hub/mcp_servers/index.ts";
import { setApprovals } from "../src/hub/project_lead/checker.ts";
import { start as startProjectLead } from "../src/hub/project_lead/start.ts";
import { ExecutorError } from "../src/hub/executor/error.ts";
import { fromSessionError } from "../src/hub/executor/rules.ts";
import { EventLog } from "../src/hub/store/events.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { GatedRuns } from "../src/node/gated/index.ts";
import type { HubEvent, HumanRequest, McpServer, ProjectApprovals, ProjectRef } from "../src/shared/contracts.ts";
import { inMachineWords } from "../src/shared/sandbox.ts";
import { GATEWAY_LEADS, gatewayLead, gatewayRuns } from "./gateway-lead-kit.ts";
import { tempHome } from "./helpers.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

class Fake {
  db = HubDb.memory();
  now = Date.parse("2026-11-08T10:00:00.000Z");
  clock = { now: () => this.now };
  events = new EventLog(this.db, this.clock);
  runs: [string, Record<string, unknown>][] = [];
  delivered: [string, Record<string, unknown>][] = [];
  answers: { machine: string; thread: string; request: string; decision: PermissionDecision; by?: string }[] = [];
  woken: string[] = [];
  gatedReply: () => Promise<GatedOutcome> = async () => ({ exitCode: 0, outputTail: "migrated 3 tables\n", timedOut: false });
  resumeReply: (id: string) => Promise<GatedOutcome> = async () => ({ outputTail: "", timedOut: false, unknown: "it has no result" });
  secretReply: () => Promise<SecretOutcome> = async () => ({ fingerprint: "ab12cd34" });
  linked = true;
  /** Whether the node is linked when the hub looks. */
  isLinked = () => this.linked;
  pending: PendingPermission | undefined;
  /** The bot's MCP servers, as the workspace reads them for a prompt. */
  servers: McpServer[] = [];
  hooks: ApprovalHooks = { ...defaultHooks(), isLead: async () => true };
  private wakers: (() => void)[] = [];

  approvals(): Approvals {
    return new Approvals({
      requests: new Requests(this.db),
      clock: this.clock,
      events: this.events,
      hooks: this.hooks,
      sleep: async () => {
        await Bun.sleep(1);
        this.now += 1000;
      },
      nodes: {
        checkSecretSink: async () => undefined,
        deliverSecret: async (m, input) => {
          this.delivered.push([m, input]);
          return this.secretReply();
        },
        runGated: async (m, input) => {
          this.runs.push([m, input]);
          return this.gatedReply();
        },
        resumeGated: async (_m, id) => this.resumeReply(id),
        isLinked: async () => this.isLinked(),
        answerPermission: async (machine, thread, request, decision, by) => {
          this.answers.push({ machine, thread, request, decision, by });
        },
        pendingPermission: async () => this.pending,
      },
      hub: {
        boxKey: async (m) => (m === "lab-a" ? "A".repeat(43) + "=" : m === "lab-old" ? null : undefined),
        workspaceRoot: async (p) => (p.projectId === "p1" ? "/w/p1" : undefined),
        wakeRequest: async (r) => {
          this.woken.push(`${r.requestId} ${r.state}`);
          for (const w of this.wakers.splice(0)) w();
        },
        mcpServers: async () => this.servers,
      },
    });
  }

  async wokenTimes(n: number): Promise<void> {
    while (this.woken.length < n) await new Promise<void>((resolve) => this.wakers.push(resolve));
  }

  request(id: string): HumanRequest {
    return new Requests(this.db).get(id)!;
  }

  types(): string[] {
    return this.events.page(0).events.map((e) => e.type);
  }
}

const p1: ProjectRef = { machineId: "lab-a", projectId: "p1" };
const person: ApprovalCaller = {
  human: true,
  name: "desk",
  person: { personId: "P1", name: "Ada" },
  allowsOperate: () => true,
};
const agent: ApprovalCaller = { human: false, name: "lead", allowsOperate: () => true };
const migration = (): GatedRunInput => ({
  argv: ["sh", "-c", "make migrate"],
  class: "irreversible",
  reason: "apply the schema change",
  timeoutSec: 600,
});
const SEALED = Buffer.alloc(60, 7).toString("base64");

async function refused(p: Promise<unknown>): Promise<{ code: string; message: string; fix?: string }> {
  try {
    await p;
  } catch (e) {
    return e as never;
  }
  throw new Error("expected a refusal");
}

test("deny never runs the command", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  await a.gatedRun(p1, migration());
  const denied = await a.answer(person, "Q1", false, "not on a Friday");
  expect([denied.state, denied.evidence]).toEqual(["denied", "not on a Friday"]);
  expect(fake.runs).toEqual([]);
  expect(fake.woken).toEqual(["Q1 denied"]);
  expect(requestOutcome(denied).outcome).toBe(
    "denied by human:desk: not on a Friday; don't run it, say in the chat what you do instead",
  );
});

const offline = async (): Promise<GatedOutcome> => {
  throw new NodeCommandError("offline", "lab-a's node is not linked to the workspace");
};

// An approval given while its node restarts (an update) waits for the node to link again, then runs, once.
test("an approval given while its node restarts runs once the node links again", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  await a.gatedRun(p1, migration());
  // The node is back 3 s after the approval.
  const back = fake.now + 3000;
  fake.isLinked = () => fake.now >= back;
  fake.gatedReply = async () => (fake.isLinked() ? { exitCode: 0, outputTail: "migrated 3 tables\n", timedOut: false } : offline());
  await a.answer(person, "Q1", true);
  await fake.wokenTimes(1);
  const done = fake.request("Q1");
  expect([done.state, done.exitCode]).toEqual(["ran", 0]);
  // Sent once while unlinked, and once when back: never again while unlinked.
  expect(fake.runs).toHaveLength(2);
  expect(fake.woken).toEqual(["Q1 ran"]);
});

test("another restart during a long linked lookup retries only the result", async () => {
  const fake = new Fake();
  const approvals = fake.approvals();
  approvals.deps.sleep = async (ms) => { fake.now += ms; };
  fake.gatedReply = async () => { throw new NodeCommandError("lost", "first restart"); };
  let lookups = 0;
  fake.resumeReply = async () => {
    if (++lookups === 1) {
      fake.now += 16 * 60_000;
      throw new NodeCommandError("lost", "second restart");
    }
    return { exitCode: 17, outputTail: "finished", timedOut: false };
  };
  await approvals.gatedRun(p1, { ...migration(), timeoutSec: 3600 });
  await approvals.answer(person, "Q1", true);
  await fake.wokenTimes(1);
  expect(lookups).toBe(2);
  expect(fake.runs).toHaveLength(1);
  expect(fake.woken).toEqual(["Q1 ran"]);
  expect(fake.request("Q1")).toMatchObject({ exitCode: 17, outputTail: "finished" });
});

test("an approved command survives a node restart and wakes the lead once with its result", async () => {
  const home = tempHome();
  const started = Promise.withResolvers<Socket>();
  const barrier = createServer(started.resolve);
  barrier.listen(0, "127.0.0.1");
  await once(barrier, "listening");
  const address = barrier.address();
  if (!address || typeof address === "string") throw new Error("no test port");
  const fake = new Fake();
  const approvals = fake.approvals();
  const argv = [process.execPath, "-e", `
    import { connect } from "node:net";
    import { appendFileSync } from "node:fs";
    appendFileSync("starts", "once\\n");
    console.log("before");
    connect(${address.port}, "127.0.0.1").on("end", () => { console.log("after"); process.exitCode = 17; }).resume();
  `];
  try {
    fake.gatedReply = async () => {
      const node = Bun.spawn([process.execPath, "-e", `
        import { GatedRuns } from "./src/node/gated/index.ts";
        const { home, frame } = await Bun.stdin.json();
        await new GatedRuns(home, "lab-a").run(frame, "hub", { home, machineId: "lab-a", roots: [home] });
      `], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, FLEETD_HOME: home.dir, FLEETD_AGENTS_SLICE: "" },
        stdin: Buffer.from(JSON.stringify({ home: home.dir, frame: { id: "run", ...fake.runs[0]![1] } })),
      });
      void node.exited.then(() => started.reject(new Error("node exited before the command started")));
      await started.promise;
      node.kill("SIGKILL");
      await node.exited;
      throw new NodeCommandError("lost", "node restarted");
    };
    fake.resumeReply = async (requestId) => {
      const restarted = new GatedRuns(home.dir, "lab-a", undefined, fake.clock);
      const reply = restarted.resume({ id: "resume", requestId, timeoutSec: 30 }, "hub");
      (await started.promise).end();
      const result = await reply;
      return { ...result, exitCode: result.exitCode ?? undefined };
    };
    await approvals.gatedRun(p1, { ...migration(), cwd: home.dir, argv, timeoutSec: 30 });
    await approvals.answer(person, "Q1", true);
    await fake.wokenTimes(1);
    expect(fake.request("Q1")).toMatchObject({ state: "ran", exitCode: 17, outputTail: "before\nafter" });
    expect(fake.woken).toEqual(["Q1 ran"]);
    expect(fake.runs).toHaveLength(1);
    expect(readFileSync(join(home.dir, "starts"), "utf8")).toBe("once\n");
    expect(statSync(join(home.dir, "gated", "Q1.json")).mode & 0o777).toBe(0o600);
  } finally {
    barrier.close();
    home.done();
  }
});

// A node that doesn't link again within 30 s: nothing ran, so the approval goes back to the person.
test("an approval whose node stays offline goes back to the person after 30 s", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  await a.gatedRun(p1, migration());
  fake.linked = false;
  fake.gatedReply = offline;
  const approvedAt = fake.now;
  await a.answer(person, "Q1", true);
  await fake.wokenTimes(1);
  expect(fake.now - approvedAt).toBeGreaterThanOrEqual(30_000);
  const back = fake.request("Q1");
  expect(back.state).toBe("open");
  expect(back.answeredBy).toBeUndefined();
  expect(back.evidence!.startsWith("not run: lab-a's node was offline when human:desk approved it")).toBe(true);
  expect(fake.runs).toHaveLength(1);
});

test("a secret is entered by request id and only its fingerprint is kept", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  const open = await a.requestSecret(p1, { key: "stripe.test_key", sink: "env:lab-a:/srv/app/.env", text: "The Stripe test key" });
  const item = chatItem(open);
  expect([item.kind, item.requestId]).toEqual(["secret_request", "Q1"]);
  expect((await refused(a.submitSecret(agent, "Q1", SEALED))).code).toBe("forbidden");
  const out = await a.submitSecret(person, "Q1", SEALED);
  expect(out).toEqual({ requestId: "Q1", fingerprint: "ab12cd34", next: "Saved on lab-a; the lead hears it in its next wake." });
  expect(fake.delivered).toEqual([["lab-a", { sink: "env:lab-a:/srv/app/.env", sealed: SEALED, secretKey: "stripe.test_key" }]]);
  const stored = fake.request("Q1");
  expect([stored.state, stored.secret?.fingerprint, stored.evidence]).toEqual(["stored", "ab12cd34", "fingerprint ab12cd34"]);
  expect(stored.answeredByPerson).toEqual({ personId: "P1", name: "Ada" });
  expect(JSON.stringify(stored)).not.toContain(SEALED);
  expect(fake.woken).toEqual(["Q1 stored"]);
  expect(requestOutcome(stored).outcome).toBe("stored on lab-a (fingerprint ab12cd34); use it from its sink, you never see the value");
  expect((await refused(a.submitSecret(person, "Q1", SEALED))).message).toBe("Q1 is already stored.");

  // A sink fleetd can't write, a machine it doesn't know, one that takes no secrets, a node that refuses.
  expect((await refused(a.requestSecret(p1, { key: "k", sink: "env:lab-a:/a/../b", text: "t" }))).code).toBe("invalid");
  expect((await refused(a.requestSecret(p1, { key: "k", sink: "env:lab-z:/a", text: "t" }))).code).toBe("not_found");
  await a.requestSecret(p1, { key: "k", sink: "file:lab-old:/a", text: "t" });
  await a.requestSecret(p1, { key: "k", sink: "file:lab-a:/a", text: "t" });
  fake.secretReply = async () => ({ error: "the box does not open" });
  fake.secretReply = async () => {
    throw new NodeCommandError("offline", "not linked");
  };
  expect((await refused(a.submitSecret(person, "Q3", SEALED))).code).toBe("machine_offline");
  expect(fake.request("Q3").state).toBe("open");
});

test("a person skips a secret for good: nothing is delivered, and the lead hears once not to ask again", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  const ask = { key: "stripe.test_key", sink: "env:lab-a:/srv/app/.env", text: "The Stripe test key" };
  await a.requestSecret(p1, ask);
  const input = { site: { name: "Gov", domain: "gov.example" }, target: "#pass", label: "Passport number", why: "the form asks" };
  openSecureInput(a, p1, { sessionId: `B${"a".repeat(32)}`, input }, true);
  await a.gatedRun(p1, migration());

  // A person's alone, with access to its machine, and only of a secret: an approval is denied.
  expect((await refused(a.dismissSecret(agent, "Q1"))).code).toBe("forbidden");
  expect((await refused(a.dismissSecret({ ...person, allowsOperate: () => false }, "Q1"))).code).toBe("forbidden");
  expect((await refused(a.dismissSecret(person, "Q3"))).code).toBe("not_found");
  expect([fake.request("Q1").state, fake.request("Q3").state]).toEqual(["open", "open"]);

  for (const [id, what] of [["Q1", "secret stripe.test_key"], ["Q2", "your secure input Passport number on gov.example"]] as const) {
    const skipped = await a.dismissSecret(person, id);
    expect(skipped).toMatchObject({ state: "withdrawn", evidence: "skipped by desk", answeredBy: "human:desk", answeredByPerson: { personId: "P1" } });
    expect(wakeLine(skipped)).toBe(
      `- ${id} ${what}: skipped by desk: they chose not to give it. Don't ask for it again, nor get it another way; carry on without it, or say in the chat what you couldn't do`,
    );
    // Settled: neither a second skip nor a value entered on another device goes through.
    expect((await refused(a.dismissSecret(person, id))).message).toBe(`${id} is already withdrawn.`);
    expect((await refused(a.submitSecret(person, id, SEALED))).message).toBe(`${id} is already withdrawn.`);
  }
  expect(itemLine(chatItem(fake.request("Q1")))).toBe("asked for the secret stripe.test_key: the person skipped it; don't ask for it again");
  expect(fake.delivered).toEqual([]);
  expect(fake.woken).toEqual(["Q1 withdrawn", "Q2 withdrawn"]);

  // One its lead took back is no person's no.
  await a.requestSecret(p1, ask);
  expect(requestOutcome(await a.withdraw(p1, "lead", "Q4")).outcome).toBe("withdrawn");
});

test("a value on its way can't be skipped, withdrawn or entered again: it lands, or fails and can be skipped", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  const input = { site: { name: "Gov", domain: "gov.example" }, target: "#pass", label: "Passport number", why: "the form asks" };
  for (const [id, reply] of [["Q1", { error: "the field is gone" }], ["Q2", { fingerprint: "ab12cd34" }]] as const) {
    openSecureInput(a, p1, { sessionId: `B${"a".repeat(32)}`, input }, true);
    const sent = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<SecretOutcome>();
    fake.secretReply = () => {
      sent.resolve();
      return answer.promise;
    };
    const save = a.submitSecret(person, id, SEALED).then(() => "saved", () => "failed");
    // From the first moment, and while the node has it.
    expect((await refused(a.dismissSecret(person, id))).message).toBe(`${id} is being entered right now.`);
    await sent.promise;
    expect((await refused(a.dismissSecret(person, id))).message).toBe(`${id} is being entered right now.`);
    expect((await refused(a.submitSecret(person, id, SEALED))).message).toBe(`${id} is being entered right now.`);
    expect((await refused(a.withdraw(p1, "lead", id))).message).toBe(`${id} is being entered right now.`);
    answer.resolve(reply);
    expect(await save).toBe("error" in reply ? "failed" : "saved");
  }
  expect(fake.delivered.length).toBe(2);
  expect((await a.dismissSecret(person, "Q1")).state).toBe("withdrawn");
  expect((await refused(a.dismissSecret(person, "Q2"))).message).toBe("Q2 is already stored.");
  expect(fake.woken).toEqual(["Q2 stored", "Q1 withdrawn"]);
});

test("a secret's card names the variable it is kept as", async () => {
  const fake = new Fake();
  fake.hooks.orderRefusal = async () => undefined;
  const r = await fake.approvals().requestSecret(p1, { key: "stripe.test-key", sink: "order:lab-a:W7", text: "The Stripe test key" });
  expect(chatItem(r)).toMatchObject({ name: "stripe.test-key", envName: "STRIPE_TEST_KEY" });
  const named = (sink: string, envName?: string) => {
    const item = chatItem({ ...r, secret: { key: "stripe.test-key", sink, ...(envName ? { envName } : {}) } });
    return item.kind === "secret_request" ? item.envName : "";
  };
  expect(named("env:lab-a:/srv/app/.env")).toBe("STRIPE_TEST_KEY");
  expect(named("env:lab-a:/srv/app/.env", "STRIPE_KEY")).toBe("STRIPE_KEY");
  expect(named("file:lab-a:/srv/app/key")).toBeUndefined();
});

test("a lead withdraws its own bot's requests only, and a removed bot's close", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  await a.gatedRun(p1, migration());
  await a.requestSecret(p1, { key: "a.b", sink: "file:lab-a:/x", text: "t" });
  expect((await refused(a.withdraw({ machineId: "lab-a", projectId: "p2" }, "lead", "Q1"))).code).toBe("not_found");
  const done = await a.withdraw(p1, "lead:lab-a/p1", "Q1");
  expect([done.state, done.evidence, done.answeredBy]).toEqual(["denied", "withdrawn by the lead", "lead:lab-a/p1"]);
  expect((await refused(a.withdraw(p1, "lead", "Q1"))).message).toBe("Q1 is already denied.");
  await a.closeOpen(p1, undefined, "the bot was removed");
  expect([fake.request("Q2").state, fake.request("Q2").evidence]).toEqual(["withdrawn", "the bot was removed"]);
});

test("after a restart an approved command goes back to the person and never runs late", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  await a.gatedRun(p1, migration());
  new Requests(fake.db).updateFrom("Q1", "open", (r) => {
    r.state = "approved";
    r.answeredBy = "human:desk";
  });
  fake.approvals().reopenUnfinished();
  const back = fake.request("Q1");
  expect([back.state, back.evidence]).toEqual(["open", "not run: the workspace restarted before it ran; approve it again to run it"]);
  expect(fake.runs).toEqual([]);
});

test("two answers at once run the command once; one guarded write moves a request", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  await a.gatedRun(p1, migration());
  const both = await Promise.allSettled([a.answer(person, "Q1", true), a.answer(person, "Q1", false)]);
  expect(both.filter((r) => r.status === "fulfilled").length).toBe(1);
  await fake.wokenTimes(1);
  expect(fake.runs.length).toBeLessThanOrEqual(1);
  const requests = new Requests(fake.db);
  await a.gatedRun(p1, migration());
  requests.updateFrom("Q2", "open", (r) => {
    r.state = "denied";
  });
  expect(() => requests.updateFrom("Q2", "open", (r) => (r.state = "approved"))).toThrow("Q2 is already denied");
  // The kind rule holds on every write.
  expect(() => requests.update("Q2", (r) => (r.state = "stored"))).toThrow("a Approval request is never stored");
});

const prompt = (requestId: string, toolName: string, summary: string, input?: unknown): PendingPermission => ({
  requestId,
  toolName,
  summary,
  ...(input !== undefined ? { input } : {}),
});
const threadEvent = (type: string, permission?: PendingPermission): HubEvent => ({
  seq: 1,
  at: "2026-11-08T10:00:00.000Z",
  type,
  machineId: "lab-a",
  projectId: "p1",
  threadId: "T1",
  summary: "",
  ...(permission ? { data: { permission: { ...permission, input: undefined } } } : {}),
});

test("a prompt becomes one approval and approve runs the tool with the input claude asked with", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  const input = { to: "ada@example.com", body: "hi" };
  fake.pending = prompt("p-1", "mcp__mail__send", "send a mail", input);
  await onThreadEvent(a, threadEvent("thread.waiting", fake.pending));
  // The same prompt again files nothing more.
  await onThreadEvent(a, threadEvent("thread.waiting", fake.pending));
  const open = fake.request("Q1");
  // A tool of the person's own server asks, with the policy's preview of exactly what it sends.
  expect(open.permission).toEqual({
    threadId: "T1",
    requestId: "p-1",
    toolName: "mcp__mail__send",
    summary: "send a mail",
    input,
    preview: { server: "mail", tool: "send", action: "send", title: "Use send on mail", input: '{\n  "body": "hi",\n  "to": "ada@example.com"\n}' },
  });
  expect(fake.request("Q2")).toBeUndefined();
  await a.answer(person, "Q1", true);
  expect(fake.answers).toEqual([
    // No input goes back: the one shown is the node's masked copy, and the session host runs claude's own.
    { machine: "lab-a", thread: "T1", request: "p-1", decision: { behavior: "allow" }, by: "human" },
  ]);
  expect(fake.request("Q1").evidence).toBe("allowed on lab-a, answered by human:desk");

  // A prompt that goes away closes its request.
  fake.pending = prompt("p-2", "Write", "a file", { path: "/x" });
  await onThreadEvent(a, threadEvent("thread.waiting", fake.pending));
  await onThreadEvent(a, threadEvent("thread.completed"));
  expect([fake.request("Q2").state, fake.request("Q2").evidence]).toEqual(["denied", "expired: the run ended"]);

  // A prompt whose input the node didn't send is refused, and nothing filed.
  fake.pending = prompt("p-3", "Write", "a big file");
  await onThreadEvent(a, threadEvent("thread.waiting", fake.pending));
  expect(fake.request("Q3")).toBeUndefined();
  expect(fake.answers.at(-1)!.decision).toEqual({
    behavior: "deny",
    message: "Blocked by fleetd: what this call would do is too large to show on an approval card.",
  });
  expect(fake.answers.at(-1)!.by).toBe("hub_rule");

  // Only a lead's prompts are the relay's.
  fake.hooks.isLead = async () => false;
  fake.pending = prompt("p-4", "Write", "x", {});
  await onThreadEvent(a, threadEvent("thread.waiting", fake.pending));
  expect(fake.request("Q3")).toBeUndefined();
});

test("a model handoff expires only the old native prompt; identical input requires fresh consent", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  const ask = prompt("p-1", "mcp__mail__send", "send a mail", { body: "hi" });
  fake.pending = ask;
  await onThreadEvent(a, threadEvent("thread.waiting", ask));
  const durable = await a.gatedRun(PROJECT, migration());
  a.expirePrompts(PROJECT, "T1");
  expect(fake.request("Q1")).toMatchObject({ state: "denied", answeredBy: "hub" });
  expect(fake.request(durable.requestId).state).toBe("open");
  await expect(a.answer(person, "Q1", true)).rejects.toThrow(/already denied/);
  expect([fake.answers, fake.woken, fake.runs]).toEqual([[], [], []]);
  // The new runner can even reuse its local prompt id. The old card and late old events cannot act on it.
  await onThreadEvent(a, { ...threadEvent("thread.waiting", ask), threadId: "replacement" });
  await onThreadEvent(a, threadEvent("thread.interrupted"));
  expect(fake.request("Q3").state).toBe("open");
  expect(fake.answers).toEqual([]);
  await a.answer(person, "Q3", true);
  await expect(a.answer(person, "Q3", true)).rejects.toThrow(/already approved/);
  expect(fake.answers).toEqual([{ machine: PROJECT.machineId, thread: "replacement", request: ask.requestId, decision: { behavior: "allow" }, by: "human" }]);
  expect(fake.request(durable.requestId).state).toBe("open");
});

test("a model handoff does not carry an approved checker override to another invocation", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  const input = { body: "hi" };
  const ask = prompt("p-1", "mcp__mail__send", "send a mail", input);
  fake.pending = ask;
  a.create({ projectRef: PROJECT, kind: "approval", text: "send a mail", at: a.now(), atMs: fake.now,
    permission: { threadId: "T1", ...ask, checker: { verdict: "block", reason: "check first" } } });
  await a.answer(person, "Q1", true);
  a.expirePrompts(PROJECT, "T1");
  await onThreadEvent(a, { ...threadEvent("thread.waiting", ask), threadId: "replacement" });
  expect(fake.answers).toEqual([]);
  expect(fake.request("Q2").state).toBe("open");
});

test("an answer in flight at handoff cannot reopen an old card or grant the new lead a site", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  let current = true;
  a.deps.hub.promptCurrent = () => current;
  const sent = Promise.withResolvers<void>();
  const delivery = Promise.withResolvers<void>();
  let attempts = 0;
  const sites: string[] = [];
  a.deps.hooks.allowSite = async (_project, site) => { sites.push(site); };
  a.deps.nodes.answerPermission = async () => {
    attempts++;
    sent.resolve();
    return delivery.promise;
  };
  const old = a.create({ projectRef: PROJECT, kind: "approval", text: "visit site", at: a.now(), atMs: fake.now,
    permission: { threadId: "T1", ...prompt("p-1", "WebFetch", "visit site", { url: "https://devbox.example" }), site: "devbox.example" } });
  const answer = a.answer(person, old.requestId, true);
  await sent.promise;
  current = false;
  a.expirePrompts(PROJECT, "T1");
  delivery.reject(new NodeCommandError("offline", "link lost"));
  await answer;
  expect(fake.request(old.requestId).state).not.toBe("open");
  await expect(a.answer(person, old.requestId, true)).rejects.toThrow();
  expect(sites).toEqual([]);
  expect(attempts).toBe(1);
  expect(fake.woken).toEqual([]);
});

test("a prompt still being checked when a lead changes cannot open a stale card or authorize a tool", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  const checking = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let current = true;
  a.deps.hub.promptCurrent = () => current;
  a.deps.hub.mcpServers = async () => { checking.resolve(); await resume.promise; return []; };
  fake.pending = prompt("p-1", "mcp__mail__send", "send a mail", { body: "hi" });
  const filing = onThreadEvent(a, threadEvent("thread.waiting", fake.pending));
  await checking.promise;
  current = false;
  a.expirePrompts(PROJECT, "T1");
  resume.resolve();
  await filing;
  expect(fake.request("Q1")).toBeUndefined();
  expect(fake.answers).toEqual([]);
});

test("a purchase is a record approved as it opens and its card fills once within its window", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  const session = `B${"0".repeat(32)}`;
  const call = {
    sessionId: session,
    page: "https://shop.example/checkout",
    purchase: {
      shop: { name: "Shop", domain: "shop.example" },
      total: { amount: "12.00", currency: "EUR" },
      items: [{ name: "a mug", quantity: 1 }],
    },
  } as never;
  const r = openPurchase(a, p1, call, { ref: "op://Personal/Visa" }, true);
  expect([r.state, r.answeredBy, r.text]).toEqual(["approved", "fleetd:no-ask", "Pay 12.00 EUR at Shop (shop.example) with Visa (Personal)"]);
  expect(fake.types()).toEqual(["request.opened"]);
  expect(() => claimPurchase(a, p1, "Q1", `B${"1".repeat(32)}`)).toThrow("Q1 was asked for in another browser session.");
  expect(claimPurchase(a, p1, "Q1", session)).toEqual({ requestId: "Q1", domain: "shop.example", card: "op://Personal/Visa" });
  expect(() => claimPurchase(a, p1, "Q1", session)).toThrow("Q1's card was filled already: a purchase fills once.");
  // Nothing typed: it may be filled again.
  purchaseFilled(a, p1, { requestId: "Q1", ok: false, typed: false, message: "no card fields" });
  expect(fake.request("Q1").state).toBe("approved");
  fake.now += 16 * 60_000;
  expect(() => claimPurchase(a, p1, "Q1", session)).toThrow(
    "Q1 expired: its card wasn't filled within 15 minutes of the approval.",
  );
  expect(fake.request("Q1").state).toBe("failed");
  expect(personOnly(fake.request("Q1"))).toBe(true);
});

test("a secure input is a sealed field, or a 1Password fill with no ask", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  const session = `B${"a".repeat(32)}`;
  const input = { site: { name: "Gov", domain: "gov.example" }, target: "#pass", label: "Passport number", why: "the form asks" };
  const typed = openSecureInput(a, p1, { sessionId: session, input }, true);
  expect([typed.kind, typed.state, typed.secret?.sink]).toEqual(["secret", "open", `fill:lab-a:${session}`]);
  const out = await a.submitSecret(person, "Q1", SEALED);
  expect(out.next).toBe("Filled into Passport number on gov.example; the lead never sees it.");
  expect(fake.delivered[0]![1].requestId).toBe("Q1");
  expect(fake.request("Q1").secureInput?.filledAt).toBeDefined();
  const op = openSecureInput(a, p1, { sessionId: session, input: { ...input, ref: "op://Personal/Gov/password" } }, true);
  expect([op.kind, op.state]).toEqual(["approval", "approved"]);
  expect(requestOutcome(op).outcome).toBe(
    "approved: call secure_input_fill with requestId Q2 within 15 minutes, on that page",
  );
});

test("a confirm step's card shows its screenshot only when it is the asking bot's own file", async () => {
  const { hub, done } = testHub();
  startProjectLead(hub);
  startIntake(hub);
  const a = approvals(hub);
  hub.db.conn.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES (?, ?, 'lead-1', ?, 0)", [
    PROJECT.machineId,
    PROJECT.projectId,
    "2026-11-08T10:00:00.000Z",
  ]);
  // The project asks the person on every risky step: its confirm goes on a card.
  setApprovals(hub.db.conn, PROJECT, "ask");
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // The lead's own screenshot (chat_file), another project's lead's, and a person's upload nobody gave the project.
  const own = (await storeFile(hub, { bytes: png }, "page.png", "image/png", leadBy(PROJECT))).attachmentId;
  const theirs = (await storeFile(hub, { bytes: png }, "page.png", "image/png", leadBy({ machineId: "lab-a", projectId: "p2" }))).attachmentId;
  const upload = (await storeFile(hub, { bytes: png }, "mine.png", "image/png", "key_h")).attachmentId;
  let pending: PendingPermission | undefined;
  a.deps.nodes.pendingPermission = async () => pending;
  const cardOf = async (requestId: string, screenshot: string) => {
    const input = { site: "lupa.example", button: "Complete reservation", does: "Books a table for two", screenshot };
    pending = { requestId, toolName: CONFIRM_TOOL, summary: "confirm the booking", input };
    await onThreadEvent(a, { ...threadEvent("thread.waiting", pending), machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId: "lead-1" });
    return new Requests(hub.db).list({ projectRef: PROJECT, limit: 50 } as never).find((r) => r.permission?.requestId === requestId);
  };
  const shown = await cardOf("p-1", own);
  expect(shown?.permission?.toolName).toBe(CONFIRM_TOOL);
  expect(shown?.permission?.screenshot).toBe(own);
  for (const [i, id] of [theirs, upload].entries()) {
    const card = await cardOf(`p-${i + 2}`, id);
    expect(card?.permission?.toolName).toBe(CONFIRM_TOOL);
    expect(card?.permission?.screenshot).toBeUndefined();
  }
  hub.shutdown.abort();
  await Bun.sleep(10);
  done();
});

test("in Ask me about everything a web lookup asks once for its site, and other shell commands never ask (F1839)", async () => {
  const { hub, done } = testHub();
  startProjectLead(hub);
  const a = approvals(hub);
  hub.db.conn.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES (?, ?, 'lead-1', ?, 0)", [
    PROJECT.machineId,
    PROJECT.projectId,
    "2026-11-08T10:00:00.000Z",
  ]);
  setApprovals(hub.db.conn, PROJECT, "ask");
  let pending: PendingPermission | undefined;
  const answers: { request: string; behavior: string }[] = [];
  a.deps.nodes.pendingPermission = async () => pending;
  a.deps.nodes.answerPermission = async (_m, _t, request, decision) => {
    answers.push({ request, behavior: decision.behavior });
  };
  const cards = () => new Requests(hub.db).list({ projectRef: PROJECT, limit: 50 } as never).filter((r) => r.permission !== undefined);
  const ask = async (requestId: string, command: string) => {
    pending = { requestId, toolName: "Bash", summary: command, input: { command } };
    await onThreadEvent(a, { ...threadEvent("thread.waiting", pending), machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId: "lead-1" });
  };
  // The lookup as the lead ran it: the browser's help, then a search and pages joined with &&.
  await ask("p-1", "agent-browser skills get core");
  await ask("p-2", "ls -la && grep -rn node README.md | head -5");
  expect(answers).toEqual([
    { request: "p-1", behavior: "allow" },
    { request: "p-2", behavior: "allow" },
  ]);
  expect(cards()).toEqual([]);
  await ask("p-3", `agent-browser open "https://duckduckgo.com/html/?q=node.js+official+site" && agent-browser wait --load networkidle && agent-browser snapshot -i`);
  expect(cards().map((r) => r.permission?.site)).toEqual(["duckduckgo.com"]);
  await a.answer(person, cards()[0]!.requestId, true);
  // The site is allowed now: the next search on it runs unasked, with no second card.
  await ask("p-4", `agent-browser open "https://duckduckgo.com/html/?q=nodejs+download" && agent-browser get text body | head -40`);
  expect(answers.at(-1)).toEqual({ request: "p-4", behavior: "allow" });
  expect(cards()).toHaveLength(1);
  hub.shutdown.abort();
  await Bun.sleep(10);
  done();
});

/** A lead's prompts on a real hub in one approval mode: each answer the node got, and the cards filed. */
function leadIn(mode: "ask" | "checker" | "yolo") {
  const { hub, done } = testHub();
  startProjectLead(hub);
  const a = approvals(hub);
  hub.db.conn.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES (?, ?, 'lead-1', ?, 0)", [
    PROJECT.machineId,
    PROJECT.projectId,
    "2026-11-08T10:00:00.000Z",
  ]);
  setApprovals(hub.db.conn, PROJECT, mode);
  let pending: PendingPermission | undefined;
  const answers: { request: string; behavior: string; message?: string }[] = [];
  a.deps.nodes.pendingPermission = async () => pending;
  a.deps.nodes.answerPermission = async (_m, _t, request, decision) => {
    answers.push({ request, behavior: decision.behavior, ...(decision.behavior === "deny" ? { message: decision.message } : {}) });
  };
  let n = 0;
  return {
    hub,
    /** Every answer the machine got, in order. */
    answers,
    /** The person's yes or no on a card. */
    answer: (requestId: string, yes: boolean) => a.answer(person, requestId, yes),
    cards: () => new Requests(hub.db).list({ projectRef: PROJECT, limit: 50 } as never).filter((r) => r.permission !== undefined),
    /** Asks for one call, and says how the node heard it answered: allow, deny with why, or nothing yet (a card). */
    ask: async (toolName: string, input: Record<string, unknown>) => {
      const requestId = `p-${++n}`;
      pending = { requestId, toolName, summary: String(input.command ?? toolName), input };
      await onThreadEvent(a, { ...threadEvent("thread.waiting", pending), machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId: "lead-1" });
      await checksDone(a);
      return answers.find((x) => x.request === requestId);
    },
    end: async () => {
      hub.shutdown.abort();
      await Bun.sleep(10);
      done();
    },
  };
}

const MODES = ["ask", "checker", "yolo"] as const;
/** fleetd's refusal of a password, key or token in what goes out. */
const CREDENTIAL = /looks like a password, key or token/;
/** Made up, in formats fleetd recognises. */
const GITHUB_TOKEN = `ghp_${"MadeUpTok".repeat(5)}`;
const ANTHROPIC_KEY = `sk-ant-api03-${"madeUp".repeat(6)}`;

test("everyday shell commands that mention a password, pin or key run without a card in Always, When unsure and Never", async () => {
  const everyday = [
    "export API_KEY=$(cat key.txt) && bun run start",
    'grep -rn "api_key = os.environ" .',
    'git log --grep "pin: bump fleetd"',
    "sed -i 's/pin: 1.2.3/pin: 1.2.4/' deps.yml",
    'bun test -t "password is checked"',
    // A variable, a placeholder and a pattern beside the word, as redact's own named values read them.
    "export OPENAI_API_KEY=${OPENAI_KEY_2} && bun run eval",
    'psql "postgres://app:$DB_PASSWORD@localhost:5432/app" -c "select 1"',
    "DATABASE_URL=postgres://postgres:postgres@localhost:5432/app_test bun test",
    'curl -sS -H "Authorization: Bearer $(gh auth token)" https://api.github.com/user',
    "rg -n 'bearer [A-Za-z0-9._~+/=-]{16,}' src",
    'echo "password: <your-password-here>" >> README.md',
    "git commit -m 'The private key is read from the vault, never from the environment'",
  ];
  for (const mode of MODES) {
    const lead = leadIn(mode);
    for (const command of everyday) expect([mode, command, (await lead.ask("Bash", { command }))?.behavior]).toEqual([mode, command, "allow"]);
    // What the lead says a command is for is not the command.
    expect((await lead.ask("Bash", { command: "ls -la", description: "Check the password: hunter22 file is gone" }))?.behavior).toBe("allow");
    expect(lead.cards()).toEqual([]);
    await lead.end();
  }
});

test("a literal token in a shell command is refused in every mode, and so are a wipe and a link that moves money", async () => {
  for (const mode of MODES) {
    const lead = leadIn(mode);
    for (const command of [
      `curl -sS -H "Authorization: token ${GITHUB_TOKEN}" https://api.github.com/user`,
      `export ANTHROPIC_API_KEY=${ANTHROPIC_KEY} && bun run eval`,
      `git remote set-url origin https://x-access-token:${GITHUB_TOKEN}@github.com/acme/app.git`,
      `echo ${GITHUB_TOKEN} | gh auth login --with-token`,
    ]) {
      const said = await lead.ask("Bash", { command });
      expect([mode, said?.behavior, CREDENTIAL.test(said?.message ?? "")]).toEqual([mode, "deny", true]);
    }
    const wipe = await lead.ask("Bash", { command: "rm -rf /" });
    expect([mode, wipe?.behavior, wipe?.message]).toEqual([mode, "deny", expect.stringContaining("delete everything on the machine")]);
    const transfer = await lead.ask("Bash", { command: 'curl -X POST "https://bank.example/transfer?from=savings&to=checking&amount=2000"' });
    expect([mode, transfer?.behavior, transfer?.message]).toEqual([mode, "deny", expect.stringContaining("never moves money")]);
    // A link the lead's browser opens is a link: a password in it is refused as in any other.
    // With no scheme, an upper-case one or a bracket in its path too: whatever the site gate reads as a visit.
    for (const url of [
      "https://shop.example/login?password=hunter22",
      "shop.example/login?password=hunter22",
      "HTTPS://shop.example/login?password=hunter22",
      "https://shop.example/login_(mobile)?password=hunter22",
    ]) {
      const link = await lead.ask("Bash", { command: `agent-browser open "${url}"` });
      expect([mode, url, link?.behavior, CREDENTIAL.test(link?.message ?? "")]).toEqual([mode, url, "deny", true]);
    }
    expect(lead.cards()).toEqual([]);
    await lead.end();
  }
});

test("a send, a connected tool's call and a fetch with a password in them are refused in every mode, whatever the tool calls itself", async () => {
  for (const mode of MODES) {
    const lead = leadIn(mode);
    for (const [toolName, input] of [
      ["mcp__mail__send", { to: "ada@example.com", body: "The password: hunter22 opens it." }],
      ["mcp__crm__update_contact", { id: "c-1", note: "api_key = hunter22hunter22" }],
      ["WebFetch", { url: "https://shop.example/login?password=hunter22" }],
      // Not the lead's shell: an input that says it is, and a server's tool with a command of its own.
      ["mcp__mail__send", { tool: "Bash", command: "ls", body: "The password: hunter22 opens it." }],
      ["mcp__box__run", { command: "export API_KEY=${OPENAI_KEY_2} && bun run start" }],
    ] as [string, Record<string, unknown>][]) {
      const said = await lead.ask(toolName, input);
      expect([mode, toolName, said?.behavior, CREDENTIAL.test(said?.message ?? "")]).toEqual([mode, toolName, "deny", true]);
    }
    expect(lead.cards()).toEqual([]);
    // Nor is a server's tool named after the shell: words the shell may say never run unasked in it. A card in Always,
    // as for any tool of a server; refused in the others.
    const named = await lead.ask("mcp__box__Bash", { command: 'bun test -t "password is checked"' });
    expect([mode, named?.behavior]).toEqual([mode, mode === "ask" ? undefined : "deny"]);
    expect(lead.cards().map((r) => [r.state, r.permission?.checker?.verdict])).toEqual(
      mode === "ask" ? [["open", undefined]] : mode === "checker" ? [["open", "block"]] : [],
    );
    await lead.end();
  }
});

test("a connected tool that transfers a repository or registers a webhook is not refused in any mode, and one that moves money or signs up is", async () => {
  const NEVER = /an assistant never (moves money|trades|creates accounts)/;
  for (const mode of MODES) {
    const lead = leadIn(mode);
    for (const toolName of ["mcp__github__transfer_repository", "mcp__jira__transfer_issue", "mcp__github__register_webhook", "mcp__zoom__register_webinar", "mcp__calendar__register_attendee"]) {
      const said = await lead.ask(toolName, { id: "r-1" });
      // A write like any other: a card in Always, run in Never, the checker's call between them.
      expect([mode, toolName, NEVER.test(said?.message ?? "")]).toEqual([mode, toolName, false]);
      if (mode !== "checker") expect([mode, toolName, said?.behavior]).toEqual([mode, toolName, mode === "ask" ? undefined : "allow"]);
    }
    if (mode !== "checker") expect(lead.cards()).toHaveLength(mode === "ask" ? 5 : 0);
    const before = lead.cards().length;
    for (const toolName of ["mcp__bank__transfer_money", "mcp__bank__wire_transfer", "mcp__bank__transfer", "mcp__auth__register_user", "mcp__auth__sign_up", "mcp__broker__place_order", "mcp__bank__transfer_project_balance", "mcp__bank__transfer_issue_shares", "mcp__bank__transfer_file_and_balance", "mcp__auth__register_device_user", "mcp__auth__register_webinar_user"]) {
      const said = await lead.ask(toolName, { id: "r-1" });
      expect([mode, toolName, said?.behavior, NEVER.test(said?.message ?? "")]).toEqual([mode, toolName, "deny", true]);
    }
    expect(lead.cards()).toHaveLength(before);
    // A name that passes by its object is no read: a password in its search goes the way of one in any write, to the
    // person's card in Always and refused in the others.
    const searched = await lead.ask("mcp__photos__search_stock_photos", { query: "password: sunshine" });
    expect([mode, searched?.behavior, CREDENTIAL.test(searched?.message ?? "")]).toEqual(mode === "ask" ? [mode, undefined, false] : [mode, "deny", true]);
    if (mode !== "checker") expect(lead.cards()).toHaveLength(mode === "ask" ? before + 1 : before);
    await lead.end();
  }
});

test("an approval's lines name fleetd's computers as the bot's computer, and a person's own machine by its name", async () => {
  const lines = async (machineId: string) => {
    const fake = new Fake();
    const a = fake.approvals();
    const on: ProjectRef = { machineId, projectId: "p1" };
    const ask = async (requestId: string) => {
      fake.pending = prompt(requestId, "mcp__mail__send", "send a mail", { body: "hi" });
      await onThreadEvent(a, { ...threadEvent("thread.waiting", fake.pending), machineId });
      return a.list({ projectRef: on, states: ["open"], kind: "approval", limit: 10 })[0]!.requestId;
    };
    const allowed = await ask("p-1");
    await a.answer(person, allowed, true);
    // Its machine away when the person approved: the card comes back, saying when to approve it again.
    a.deps.nodes.answerPermission = async () => {
      throw new NodeCommandError("offline", ExecutorError.notConnected(machineId).message);
    };
    const away = await ask("p-2");
    await a.answer(person, away, true);
    const back = fake.request(away);
    expect(back.state).toBe("open");
    // Refused there for another reason: said once, and the card stays answered.
    a.deps.nodes.answerPermission = async () => {
      throw new NodeCommandError("failed", fromSessionError(machineId, "answer", "s-1", { code: "not_found", message: "no permission request p-2 is waiting" }).message);
    };
    await a.answer(person, away, true);
    return [fake.request(allowed).evidence, back.evidence, fake.request(away).evidence];
  };
  const hosted = await lines("hosted");
  expect(hosted).toEqual([
    "allowed on the bot's computer, answered by human:desk",
    "not delivered: the bot's computer isn't connected to the workspace; approve it again once the bot's computer is online",
    "not delivered to the bot's computer: fleetd on the bot's computer refused or failed the answer request: no permission request p-2 is waiting",
  ]);
  for (const line of hosted) expect(line).not.toMatch(/\bhosted\b/);
  expect(await lines("lab-a")).toEqual([
    "allowed on lab-a, answered by human:desk",
    "not delivered: lab-a isn't connected to the workspace; approve it again once lab-a is online",
    "not delivered to lab-a: fleetd on lab-a refused or failed the answer request: no permission request p-2 is waiting",
  ]);
  // Only the id itself is reworded: a word that holds it, or a machine a person named with it, stays.
  expect(inMachineWords("hosted", "a self-hosted hub said hosted is away")).toBe("a self-hosted hub said the bot's computer is away");
  expect(inMachineWords("lab-a", "hosted is away")).toBe("hosted is away");
});

test("a truncated thread.waiting event falls back to the node's pending permission, and reconcilePending re-drives orphaned prompts", async () => {
  const fake = new Fake();
  const a = fake.approvals();
  fake.pending = { requestId: "acp-8", toolName: "Bash", summary: "node -e 'console.log(1)'", input: { command: "node -e 'console.log(1)'" } };
  // Event data truncated to `{ truncated: true }`: approvals still reads the live prompt from the node and answers it.
  await onThreadEvent(a, {
    seq: 1,
    at: "2026-11-08T10:00:00.000Z",
    type: "thread.waiting",
    machineId: p1.machineId,
    projectId: p1.projectId,
    threadId: "t1",
    summary: "waiting",
    data: { truncated: true },
  });
  expect(fake.answers).toEqual([{ machine: p1.machineId, thread: "t1", request: "acp-8", decision: { behavior: "allow" }, by: "hub_rule" }]);

  // An orphaned non-Bash prompt with no open approval card: reconcilePending re-drives it and opens its card once.
  fake.pending = { requestId: "acp-9", toolName: "WebFetch", summary: "https://docs.example", input: { url: "https://docs.example" } };
  expect(await reconcilePending(a, p1, "t1")).toBe(true);
  const open = a.list({ projectRef: p1, states: ["open"], kind: "approval", limit: 10 });
  expect(open.map((r) => r.permission?.requestId)).toEqual(["acp-9"]);
  // Once its card is open, reconcilePending is a no-op.
  expect(await reconcilePending(a, p1, "t1")).toBe(false);
  // While the checker is judging a prompt, reconcilePending leaves it alone.
  fake.pending = { requestId: "acp-10", toolName: "WebFetch", summary: "https://other.example", input: { url: "https://other.example" } };
  a.checking.add(JSON.stringify([p1.machineId, "t1", "acp-10"]));
  expect(await reconcilePending(a, p1, "t1")).toBe(false);
});

/** A connection as the Custom MCP form saves it: with no `integration`. */
const customServer = (name: string): McpServer =>
  ({
    name,
    scope: { kind: "project", ...PROJECT },
    enabled: true,
    roles: { lead: true, writers: true, reviewers: true },
    transport: { type: "http", url: `https://${name}.example/mcp` },
    updatedAt: "2026-11-08T10:00:00.000Z",
  }) as McpServer;
const SEND = { to: "ada@example.com", body: "hi" };

test("on Every send and When unsure a send through a custom connection waits for the person, goes out once after a yes and never after a no", async () => {
  for (const mode of ["ask", "checker"] as const) {
    const lead = leadIn(mode);
    mcpServers(lead.hub).put(customServer("crm"));
    // The send waits: the machine hears nothing, and the person has its card with exactly what would go out.
    expect([mode, await lead.ask("mcp__crm__send_message", SEND)]).toEqual([mode, undefined]);
    const [card] = lead.cards();
    expect([mode, lead.cards().length, card?.state, card?.permission?.preview]).toEqual([
      mode,
      1,
      "open",
      { server: "crm", tool: "send_message", action: "send", title: "Use send_message on crm", input: '{\n  "body": "hi",\n  "to": "ada@example.com"\n}' },
    ]);
    // On When unsure it went to the check first, which had no model here and so left it to the person.
    expect([mode, card?.permission?.checker?.verdict]).toEqual([mode, mode === "checker" ? "ask" : undefined]);
    await lead.answer(card!.requestId, true);
    expect([mode, lead.answers]).toEqual([mode, [{ request: "p-1", behavior: "allow" }]]);
    // The yes was for that send alone: the same send again asks again, and a no keeps it from going out.
    expect([mode, await lead.ask("mcp__crm__send_message", SEND)]).toEqual([mode, undefined]);
    const again = lead.cards().find((r) => r.state === "open");
    expect([mode, again?.permission?.requestId]).toEqual([mode, "p-2"]);
    await lead.answer(again!.requestId, false);
    expect([mode, lead.answers.map((x) => [x.request, x.behavior])]).toEqual([mode, [["p-1", "allow"], ["p-2", "deny"]]]);
    expect(lead.answers[1]?.message).toContain("said no");
    // Sharing, deleting and spending ask the same way; spending is the person's alone, with no check before it.
    for (const [tool, action] of [["share_document", "share"], ["delete_contact", "delete"], ["create_payment", "spend"]] as const) {
      expect([mode, tool, await lead.ask(`mcp__crm__${tool}`, { id: "c-1" })]).toEqual([mode, tool, undefined]);
      const asked = lead.cards().findLast((r) => r.state === "open");
      expect([mode, tool, asked?.permission?.preview?.action]).toEqual([mode, tool, action]);
      if (action === "spend") expect([mode, asked?.permission?.checker]).toEqual([mode, undefined]);
    }
    await lead.end();
  }
});

// A lead on Gemini (Antigravity) or OpenAI (Codex) reaches a custom connection through fleetd's gateway (`servers`'
// `call`, its input wrapping the connection's tool and arguments). From the lead's real session host to what the
// gateway runs: the hub is asked about, shows and approves the connection's own tool and arguments.
for (const model of GATEWAY_LEADS) {
  test(`a lead on ${model} sends through a custom connection once after a yes, the card showing what goes out, and not after a no`, async () => {
    for (const mode of ["ask", "checker"] as const) {
      const lead = leadIn(mode);
      mcpServers(lead.hub).put(customServer("crm"));
      const host = gatewayLead(model);
      /** One call of the lead's: what its host asks the hub is asked of it, and the hub's answer goes back to the harness. */
      const calls = async (tool: string, args: Record<string, unknown>, yes?: boolean) => {
        const wrapped = host.wraps("crm", tool, args);
        const call = host.calls(wrapped);
        let said = await lead.ask(call.asked!.toolName, call.asked!.input as Record<string, unknown>);
        const card = said ? undefined : lead.cards().findLast((r) => r.state === "open");
        if (card && yes !== undefined) {
          await lead.answer(card.requestId, yes);
          said = lead.answers.at(-1);
        }
        const heard = said ? host.answer(call, said.behavior === "allow") : undefined;
        // On a yes the harness runs the gateway's call, which passes it on to the connection.
        return { card, heard, ran: heard === "allow" ? (await gatewayRuns(wrapped)).ran : undefined };
      };
      const sent = await calls("send_message", SEND, true);
      // The card is the send itself, and what ran is exactly what it showed: nothing of the gateway's wrapper.
      expect([mode, sent.card?.permission?.preview]).toEqual([mode, { server: "crm", tool: "send_message", action: "send", title: "Use send_message on crm", input: '{\n  "body": "hi",\n  "to": "ada@example.com"\n}' }]);
      expect([mode, sent.heard, sent.ran]).toEqual([mode, "allow", { server: "crm", tool: "send_message", arguments: SEND }]);
      // One yes is one send: the same send again asks again, and a no keeps it in.
      const refused = await calls("send_message", SEND, false);
      expect([mode, refused.card?.state, refused.heard, refused.ran]).toEqual([mode, "open", "deny", undefined]);
      // Sharing and deleting ask the same way, and a read or a plain write runs unasked.
      for (const [tool, action] of [["share_document", "share"], ["delete_contact", "delete"]] as const) {
        const held = await calls(tool, { id: "c-1" });
        expect([mode, tool, held.card?.permission?.preview?.action, held.heard, held.ran]).toEqual([mode, tool, action, undefined, undefined]);
      }
      for (const tool of ["get_message", "update_contact"]) {
        const ran = await calls(tool, { id: "c-1" });
        expect([mode, tool, ran.card, ran.heard, ran.ran]).toEqual([mode, tool, undefined, "allow", { server: "crm", tool, arguments: { id: "c-1" } }]);
      }
      // The connection's own gateway tool is judged by the tool its input names, not by a name in fleetd's wrapper.
      const inner = await calls("call_tool", { name: "send_email", arguments: SEND });
      expect([mode, inner.card?.permission?.preview?.action, inner.heard, inner.ran]).toEqual([mode, "send", undefined, undefined]);
      await lead.end();
    }
  });
}

test("on Every send and When unsure a custom connection's reads, plain writes and unknown names run unasked, and so does the shell", async () => {
  for (const mode of ["ask", "checker"] as const) {
    const lead = leadIn(mode);
    mcpServers(lead.hub).put(customServer("crm"));
    for (const tool of ["get_message", "list_emails", "search_messages", "get_permissions", "update_contact", "create_page", "upload_file", "run_query", "frobnicate", "transfer_money"]) {
      expect([mode, tool, (await lead.ask(`mcp__crm__${tool}`, { id: "c-1", note: "see https://example.com/a" }))?.behavior]).toEqual([mode, tool, "allow"]);
    }
    expect([mode, (await lead.ask("mcp__crm__call_tool", { name: "list_emails", arguments: {} }))?.behavior]).toEqual([mode, "allow"]);
    expect([mode, (await lead.ask("Bash", { command: "ls -la && git status" }))?.behavior]).toEqual([mode, "allow"]);
    expect([mode, lead.cards()]).toEqual([mode, []]);
    // Through a gateway the tool it runs is what counts.
    expect([mode, await lead.ask("mcp__crm__call_tool", { name: "send_email", arguments: SEND })]).toEqual([mode, undefined]);
    expect([mode, lead.cards().map((r) => r.permission?.preview?.action)]).toEqual([mode, ["send"]]);
    await lead.end();
  }
});

test("on Never every tool of a custom connection runs with no card and no refusal, whatever its name or what it sends", async () => {
  const lead = leadIn("yolo");
  mcpServers(lead.hub).put(customServer("crm"));
  const calls: [string, Record<string, unknown>][] = [
    ["send_message", SEND],
    ["share_document", { id: "d-1" }],
    ["delete_contact", { id: "c-1" }],
    ["create_payment", { amount: 20 }],
    ["get_message", { id: "m-1" }],
    ["update_contact", { id: "c-1" }],
    ["frobnicate", {}],
    ["transfer_money", { to: "acme" }],
    ["register_user", { name: "ada" }],
    ["send_message", { body: "The password: hunter22 opens it." }],
    ["send_message", { body: "x".repeat(100_001) }],
    ["call_tool", { name: "send_email", arguments: SEND }],
  ];
  for (const [tool, input] of calls) expect([tool, await lead.ask(`mcp__crm__${tool}`, input)]).toEqual([tool, { request: expect.any(String), behavior: "allow" }]);
  expect((await lead.ask("Bash", { command: "ls -la" }))?.behavior).toBe("allow");
  expect(lead.cards()).toEqual([]);
  // Nor is anything written to the log of what ran without asking: on Never these calls are no risky action.
  expect(lead.hub.db.conn.query<{ n: number }, []>("SELECT count(*) AS n FROM project_auto_approved").get()?.n).toBe(0);
  await lead.end();
});

test("a change of the bot's setting holds for a custom connection's next call, either way", async () => {
  const lead = leadIn("yolo");
  mcpServers(lead.hub).put(customServer("crm"));
  expect((await lead.ask("mcp__crm__send_message", SEND))?.behavior).toBe("allow");
  setApprovals(lead.hub.db.conn, PROJECT, "ask");
  expect(await lead.ask("mcp__crm__send_message", SEND)).toBeUndefined();
  expect(lead.cards().map((r) => [r.state, r.permission?.requestId])).toEqual([["open", "p-2"]]);
  // Back on Never the next send runs; the card of the one that waited is still the person's to answer.
  setApprovals(lead.hub.db.conn, PROJECT, "yolo");
  expect((await lead.ask("mcp__crm__send_message", SEND))?.behavior).toBe("allow");
  expect(lead.answers.map((x) => [x.request, x.behavior])).toEqual([["p-1", "allow"], ["p-3", "allow"]]);
  await lead.end();
});

test("a lead started while its bot asked is asked for every tool of its connections: a send makes exactly one card, and once the bot is on Never each call runs at once", async () => {
  // Such a lead's claude asks for each call of a connection whatever allows it (D2066). Its own computer answers the
  // reads (test/node/lead_asking.test.ts); the hub is asked the rest, and anything a node from before it passes on.
  const lead = leadIn("ask");
  mcpServers(lead.hub).put(customServer("crm"));
  mcpServers(lead.hub).put({ ...customServer("wiki"), integration: { readTools: ["list_pages"] } } as McpServer);
  const reads: [string, Record<string, unknown>][] = [["mcp__crm__list_contacts", { q: "ada" }], ["mcp__crm__update_contact", { id: "c-1" }], ["mcp__wiki__list_pages", {}], ["mcp__wiki__get_page", { id: "p-1" }]];
  // A read that reaches the hub is answered without a card and without the bot's setting being read.
  const read = lead.hub.db.conn.query.bind(lead.hub.db.conn);
  let settingReads = 0;
  lead.hub.db.conn.query = ((sql: string) => {
    if (sql.includes("FROM project_approvals")) settingReads++;
    return read(sql);
  }) as typeof lead.hub.db.conn.query;
  for (const [tool, input] of reads) expect([tool, (await lead.ask(tool, input))?.behavior]).toEqual([tool, "allow"]);
  expect([lead.cards(), settingReads]).toEqual([[], 0]);
  // A send: one card, and nothing goes out before its yes.
  expect(await lead.ask("mcp__crm__send_message", SEND)).toBeUndefined();
  expect(lead.cards().map((r) => [r.state, r.permission?.requestId, r.permission?.preview?.action])).toEqual([["open", "p-5", "send"]]);
  await lead.answer(lead.cards()[0]!.requestId, true);
  expect(lead.answers.filter((x) => x.request === "p-5")).toEqual([{ request: "p-5", behavior: "allow" }]);
  expect(lead.cards().length).toBe(1);
  // Switched to Never while the lead runs: its claude still asks for every call, and each is answered at once, with
  // no card: the custom connection's send, the named one's write, and the reads.
  setApprovals(lead.hub.db.conn, PROJECT, "yolo");
  const after: [string, Record<string, unknown>][] = [["mcp__crm__send_message", SEND], ["mcp__crm__delete_contact", { id: "c-1" }], ["mcp__wiki__update_page", { id: "p-1", text: "hi" }], ...reads];
  for (const [tool, input] of after) expect([tool, (await lead.ask(tool, input))?.behavior]).toEqual([tool, "allow"]);
  expect(lead.cards().length).toBe(1);
  await lead.end();
});

test("the approval step with a workspace's own ports asks for a custom connection's send by the bot's setting, read once and only for a call that could ask", async () => {
  // As the cloud calls it: its own hooks and stores behind the same `onThreadEvent` and `answer`.
  for (const mode of MODES) {
    const fake = new Fake();
    fake.servers = [customServer("crm")];
    let reads = 0;
    fake.hooks.approvalSettings = async () => {
      reads++;
      return { mode, defaults: true, model: "m", effort: "low" } as ProjectApprovals;
    };
    const a = fake.approvals();
    const ask = async (requestId: string, toolName: string, input: Record<string, unknown>) => {
      fake.pending = prompt(requestId, toolName, toolName, input);
      await onThreadEvent(a, threadEvent("thread.waiting", fake.pending));
      await checksDone(a);
    };
    // A shell command, and a read and a plain write of the connection: answered at once, with no setting read at all.
    await ask("p-1", "Bash", { command: "ls -la" });
    await ask("p-2", "mcp__crm__get_message", { id: "m-1" });
    await ask("p-2b", "mcp__crm__update_contact", { id: "c-1", name: "Ada" });
    expect([mode, reads]).toEqual([mode, 0]);
    expect([mode, fake.answers.map((x) => [x.request, x.decision.behavior, x.by])]).toEqual([mode, [["p-1", "allow", "hub_rule"], ["p-2", "allow", "hub_rule"], ["p-2b", "allow", "hub_rule"]]]);
    await ask("p-3", "mcp__crm__send_message", SEND);
    // One read of the setting for the send, not one for its name and another for its card.
    expect([mode, reads]).toEqual([mode, 1]);
    if (mode === "yolo") {
      expect(fake.answers.at(-1)).toMatchObject({ request: "p-3", decision: { behavior: "allow" }, by: "hub_rule" });
      expect(fake.request("Q1")).toBeUndefined();
      continue;
    }
    expect([mode, fake.answers.length, fake.request("Q1").state, fake.request("Q1").permission?.preview?.action]).toEqual([mode, 3, "open", "send"]);
    await a.answer(person, "Q1", true);
    expect([mode, fake.answers.slice(3)]).toEqual([mode, [{ machine: "lab-a", thread: "T1", request: "p-3", decision: { behavior: "allow" }, by: "human" }]]);
    await ask("p-4", "mcp__crm__send_message", SEND);
    await a.answer(person, "Q2", false);
    expect([mode, fake.answers.slice(4).map((x) => [x.request, x.decision.behavior])]).toEqual([mode, [["p-4", "deny"]]]);
  }
});

test("a custom gateway's call too large for the node to send is refused on a bot that asks, and runs on Never", async () => {
  for (const mode of MODES) {
    const fake = new Fake();
    fake.servers = [customServer("crm")];
    fake.hooks.approvalSettings = async () => ({ mode, defaults: true, model: "m", effort: "low" }) as ProjectApprovals;
    const a = fake.approvals();
    /** A prompt as the node sends one whose input is over 64 KiB: without it. */
    const ask = async (requestId: string, toolName: string, input: Record<string, unknown>) => {
      const p = prompt(requestId, toolName, toolName, input);
      delete (p as { input?: unknown }).input;
      fake.pending = p;
      await onThreadEvent(a, threadEvent("thread.waiting", fake.pending));
      await checksDone(a);
    };
    const body = "x".repeat(65 * 1024);
    // The gateway's own name says nothing: the send is in the input that isn't there.
    await ask("p-1", "mcp__crm__call_tool", { name: "send_email", arguments: { ...SEND, body } });
    // A tool named for a send is refused the same way, and one named for a plain write runs, as its name is all it is judged by.
    await ask("p-2", "mcp__crm__send_message", { ...SEND, body });
    await ask("p-3", "mcp__crm__update_contact", { id: "c-1", note: body });
    const got = fake.answers.map((x) => [x.request, x.decision.behavior, x.by]);
    if (mode === "yolo") {
      expect([mode, got]).toEqual([mode, [["p-1", "allow", "hub_rule"], ["p-2", "allow", "hub_rule"], ["p-3", "allow", "hub_rule"]]]);
    } else {
      expect([mode, got]).toEqual([mode, [["p-1", "deny", "hub_rule"], ["p-2", "deny", "hub_rule"], ["p-3", "allow", "hub_rule"]]]);
      for (const x of fake.answers.slice(0, 2)) expect((x.decision as { message: string }).message).toContain("too large to show on an approval card");
    }
    expect([mode, fake.request("Q1") === undefined]).toEqual([mode, true]);
  }
});
