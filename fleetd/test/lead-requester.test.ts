import { afterEach, expect, test } from "bun:test";
import { requireLeadForAdmin } from "../src/hub/api/bot_admin.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { automations } from "../src/hub/automations/index.ts";
import { start as startAutomations } from "../src/hub/automations/loops.ts";
import { expired, send, sendHeld } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { watcherFindingWake } from "../src/hub/chat/lead_text.ts";
import { stopOrder } from "../src/hub/chat/stop.ts";
import { askLine, unanswered } from "../src/hub/chat/unanswered.ts";
import { put } from "../src/hub/intake/attachments.ts";
import { aboutFor, touched, turnOrders } from "../src/hub/chat/about.ts";
import { ClaudeAccountStore, whoseForTask } from "../src/hub/claude_accounts/index.ts";
import { executors, uuidFrom } from "../src/hub/executor/index.ts";
import { sendRunId, sendWith } from "../src/hub/executor/sessions.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { registerLeadCalls } from "../src/hub/leads/calls.ts";
import { RETRY_LINE } from "../src/hub/leads/cut_off.ts";
import { leads } from "../src/hub/leads/index.ts";
import { bindInput, runInput } from "../src/hub/leads/inputs.ts";
import { LeadWakes, triggerLines } from "../src/hub/leads/lead_wakes.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { link } from "../src/hub/link/server.ts";
import { register as registerMachines } from "../src/hub/machine_setup/tools.ts";
import { CAP_LAUNCH_AHEAD, CAP_LEAD_GROUP, CAP_MODEL_ACCOUNTS, CAP_MODEL_TURN_ACCOUNT } from "../src/shared/node_link.ts";
import { ModelAccountStore, PROVIDERS } from "../src/hub/model_accounts/index.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { orderChips } from "../src/hub/leads/chips.ts";
import { readWorkstream } from "../src/hub/leads/records.ts";
import { answer as memoryCall } from "../src/hub/memory/calls.ts";
import { Memory, userTarget } from "../src/hub/memory/index.ts";
import { personMessages, standing } from "../src/hub/project_lead/checker_turn.ts";
import { erase } from "../src/hub/project_lead/erase.ts";
import { entryOr, prompts as settings } from "../src/hub/prompts/store.ts";
import { onReceipt, RECEIPT_GRACE_MS, send as steer, sweep } from "../src/hub/steer/index.ts";
import { get as receipt } from "../src/hub/steer/store.ts";
import { WriteError, WriteQueue, writeQueue } from "../src/hub/queue/index.ts";
import { taskResultLines } from "../src/hub/tasks/render.ts";
import { verdict } from "../src/hub/watchers/rules.ts";
import { CodexDriver } from "../src/node/runner/host/codex.ts";
import { systemNow } from "../src/node/runner/host/mapper.ts";
import { started } from "../src/node/sessions/state.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import type { RunInfo, SessionSummary } from "../src/shared/sessions.ts";
import { answering, nodeRuns, nodeTurn } from "./lead-input.ts";

const bot = { machineId: "devbox", projectId: "shop" };
const otherBot = { ...bot, projectId: "another" };
const thread = { machineId: bot.machineId, threadId: "lead" };
const admin = { personId: "admin", name: "Ada" };
const member = { personId: "member", name: "Bo" };
let done: (() => void) | undefined;
afterEach(() => done?.());

function setup(dispatch = false) {
  const t = testHub();
  done = t.done;
  const { hub } = t;
  store(hub).projectsUpsertMany(bot.machineId, [bot, otherBot].map((r) => ({
    ...store(hub).projectGet(PROJECT)!, ...r, workspaceRoot: `/srv/${r.projectId}`,
  })));
  hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('admin', 'Ada', 'admin', 1), ('member', 'Bo', 'member', 2)");
  const runs: string[] = [];
  const prompts: string[] = [];
  leadWiring(hub).ports.launch = async (m, input) => {
    prompts.push(input.prompt);
    if (!input.ahead) runs.push(uuidFrom(`run\n${m}\n${input.clientRequestId}`));
    return thread.threadId;
  };
  hub.area("write_queue", (h) => new WriteQueue(h, {
    isConnected: () => true,
    awaitLive: async () => {},
    sendWith: async (target, text, id, opts) => {
      prompts.push(text);
      runs.push(sendRunId(target, id));
      if (dispatch) return sendWith(hub, target, text, id, opts);
      return {};
    },
  }));
  const said = new Map<string, string>();
  const say = async (person: typeof member, text = "Check the report", client: "app" | "shortcuts" = "app") => {
    const who = { ...caller("operate", true, person), keyId: person.personId };
    const { message } = await send(hub, who, { projectRef: bot, text, client, clientRequestId: crypto.randomUUID() });
    expect(message.person).toEqual(person);
    said.set(runs.at(-1)!, message.messageId);
    return runs.at(-1)!;
  };
  const guard = () => requireLeadForAdmin(hub, bot, "automations");
  // The lead names the message that asked (`requestedBy`, by the run it went in as); with none, no person asked.
  const open = (asked?: string) =>
    workstreams(hub).open({ projectRef: bot, channel: "lead", text: "Report", by: "lead", clientRequestId: crypto.randomUUID(), ...(asked ? { requestedBy: said.get(asked)! } : {}) })
      .workstreamId;
  return { hub, say, said, guard, open, runs, prompts, clock: t.clock };
}

test("only structured chips from a person reach the lead and bind the order opened for their message", async () => {
  const { hub, runs, prompts, open, say } = setup();
  const chips = [{ model: "claude-opus-5-5", effort: "high", speed: "fast", start: 5, end: 23 } as const];
  const input = { projectRef: bot, text: "With Opus 5.5 high fast", chips, clientRequestId: "chip" };
  await expect(send(hub, caller("operate", false), input)).rejects.toThrow("Only a person");
  const { message } = await send(hub, caller("operate", true, member), input);
  expect(chat(hub).byId(message.messageId)?.chips).toEqual(chips);
  expect(prompts.join("\n")).toContain("Model chips in order: claude-opus-5-5 high fast");
  nodeTurn(hub, thread, runs);
  expect(orderChips(hub, open())).toEqual(chips);
  const plain = await say(member, "/claude-opus-5-5 high fast /tmp/notes");
  nodeTurn(hub, thread, [plain]);
  expect(orderChips(hub, open(plain))).toEqual([]);
  expect(orderChips(hub, workstreams(hub).open({ projectRef: bot, channel: "lead", text: "Report", by: "lead", clientRequestId: "cited", requestedBy: message.messageId }).workstreamId)).toEqual(chips);
});

test("one person's mixed turn requires requestedBy and never shares chips between asks", async () => {
  const { hub, open, said } = setup();
  const ask = (text: string, model?: string) => {
    const { message } = chat(hub).add(bot, { author: "human", person: member, text, delivery: "turn", ...(model ? { chips: [{ model, effort: "high" }] } : {}) });
    said.set(text, message.messageId);
    return message;
  };
  const plain = ask("Login bug");
  const first = ask("Export", "gpt-6.3-astra");
  const second = ask("Import", "claude-opus-5-5");
  answering(hub, bot, first, second);
  expect(() => open()).toThrow("requestedBy");
  expect(orderChips(hub, open("Export"))).toEqual(first.chips!);
  expect(orderChips(hub, open("Import"))).toEqual(second.chips!);
  answering(hub, bot, plain, first);
  expect(() => open()).toThrow("requestedBy");
  const old = open("Login bug");
  expect(orderChips(hub, old)).toEqual([]);
  registerLeadCalls(hub);
  const edit = (requestedBy?: string) => leadCalls(hub).handler("brief_create")!(
    { projectRef: bot, by: "lead", agent: { kind: "lead" } },
    { op: "brief_create", workstreamId: old, requestedBy, brief: { goal: "Report", why: "Review", constraints: [], pointers: [], doneWhen: ["Ready"] } } as never,
  );
  await edit();
  expect(orderChips(hub, old)).toEqual([]);
  await edit(first.messageId);
  expect(orderChips(hub, old)).toEqual(first.chips!);
});

test("an automation draft and the direct request starting the lead have independent turns", async () => {
  const { hub, say, said, runs, prompts, guard } = setup();
  registerLeadCalls(hub);
  workstreams(hub).intake({ projectRef: bot, text: "Routine draft", channel: "automation", clientRequestId: "draft", by: "automation:daily" });
  await say(admin, "Direct request");
  // The launch is Ada's turn; the automation's draft, no person's, wakes the lead in a turn of its own.
  expect(runs).toHaveLength(1);
  expect(prompts[0]).toContain("Direct request");
  expect(prompts[0]).not.toContain("Routine draft");
  const [draft] = leads(hub).records.workstreamsList({ projectRef: bot, state: "open", limit: 5 });
  leadWiring(hub).ports.send = async (target, text, key) => (await writeQueue(hub).send(target, text, key)).queued;
  await leads(hub).wakes["flush"](bot, [{ kind: "intent", workstreamId: draft!.workstreamId, text: "Routine draft" }]);
  expect(runs).toHaveLength(2);
  expect(prompts.at(-1)).toContain("Routine draft");
  expect(prompts.at(-1)).not.toContain("Direct request");
  nodeTurn(hub, thread, [runs[1]!], [runs[0]!]);
  expect(guard).toThrow("admins");
  nodeTurn(hub, thread, [runs[0]!]);
  expect(await leadCalls(hub).answer(bot.machineId, {
    id: "direct", cwd: "/srv/shop", threadId: thread.threadId,
    call: { op: "brief_create", text: "Report", requestedBy: said.get(runs[0]!), brief: { goal: "Report", why: "Review", constraints: [], pointers: [], doneWhen: ["Ready"] } },
  })).toMatchObject({ result: { workstreamId: "W2" } });
  expect(readWorkstream(hub.db.conn, "W2")?.startedBy).toEqual(admin);
});

test("an unsent chat split from a draft is held again on expiry and keeps its original run", async () => {
  const { hub, prompts, runs, clock } = setup();
  const queue = writeQueue(hub);
  queue.writer.isConnected = () => false;
  queue.writer.awaitLive = (_, signal) => new Promise(resolve => signal?.addEventListener("abort", () => resolve()));
  workstreams(hub).intake({ projectRef: bot, text: "Routine draft", channel: "automation", clientRequestId: "draft", by: "automation:daily" });
  // Ada's own draft: a launch takes only its asker's pending orders.
  const [draft] = leads(hub).records.workstreamsList({ projectRef: bot, state: "open", limit: 5 });
  leads(hub).records.workstreamPut({ ...draft!, startedBy: admin });
  const { message } = await send(hub, caller("operate", true, admin), { projectRef: bot, text: "Direct request", client: "app", clientRequestId: "new" });
  expect(prompts[0]).not.toContain(message.text);
  const [pending] = hub.db.all<{ expires_ms: number; client_request_id: string }>("SELECT expires_ms, client_request_id FROM queued_writes");
  const original = sendRunId(thread, pending!.client_request_id);
  clock.ms = pending!.expires_ms + 1;
  queue.start();
  const event = hub.db.all<{ data: string }>("SELECT data FROM events").map(row => JSON.parse(row.data)).find(event => event.type === "write.expired");
  expired(hub, event.data);
  expect(chat(hub).held(bot).map(held => held.messageId)).toEqual([message.messageId]);
  expect(message.delivery).toBe("queued");
  queue.writer.isConnected = () => true;
  await sendHeld(hub, bot);
  expect(runs.slice(1)).toEqual([original]);
  expect(runInput(hub, bot, thread, original)).toEqual({ kind: "chat", messageIds: [message.messageId] });
  expect(chat(hub).held(bot)).toEqual([]);
  queue.stop();
});

test("a move delivers held human and agent messages once with distinct bindings", async () => {
  const { hub, runs, prompts, guard } = setup();
  leads(hub).records.leadPut({ projectRef: bot, threadId: "old", threadMachine: PROJECT.machineId, sessionGeneration: 1, startedAt: new Date(hub.clock.now()).toISOString() });
  const held = { held: true, delivery: "queued" as const };
  const routine = chat(hub).add(bot, { ...held, author: "agent", by: "agent", text: "Routine update" }).message;
  const first = chat(hub).add(bot, { ...held, author: "human", person: admin, text: "Direct request" }).message;
  const second = chat(hub).add(bot, { ...held, author: "human", person: member, text: "Other request" }).message;
  expect(await leads(hub).moveLead(bot, bot.machineId, "offline")).toBe(true);
  expect(chat(hub).held(bot).map(message => message.messageId)).toEqual([routine.messageId, second.messageId]);
  await sendHeld(hub, bot);
  expect(chat(hub).held(bot)).toEqual([]);
  expect(runs).toHaveLength(3);
  for (const [index, message] of [first, routine, second].entries()) {
    expect(prompts.map(text => text.includes(message.text))).toEqual(runs.map((_, slot) => slot === index));
    expect(runInput(hub, bot, thread, runs[index]!)).toEqual({ kind: "chat", messageIds: [message.messageId] });
    nodeTurn(hub, thread, [runs[index]!]);
    if (message === first) expect(guard).not.toThrow();
    else expect(guard).toThrow("admins");
  }
});

function movingLead() {
  const fixture = setup();
  const { hub } = fixture;
  const old = { machineId: PROJECT.machineId, threadId: "old" };
  const area = leads(hub);
  area.records.leadPut({ projectRef: bot, threadId: old.threadId, threadMachine: old.machineId, sessionGeneration: 1, startedAt: new Date(hub.clock.now()).toISOString() });
  const queue = writeQueue(hub);
  const sendWith = queue.writer.sendWith;
  const node = { online: true };
  queue.writer.isConnected = machine => machine === bot.machineId || node.online;
  queue.writer.awaitLive = (_, signal) => new Promise(resolve => signal?.addEventListener("abort", () => resolve()));
  const ask = async (person: typeof admin, text: string) => (await send(hub, caller("operate", true, person), { projectRef: bot, text, client: "app", clientRequestId: text })).message;
  const order = () => area.records.workstreamCreate({ projectRef: bot, title: "Report", text: "Report", channel: "app", by: "human", at: new Date(hub.clock.now()).toISOString() }).workstream.workstreamId;
  return { ...fixture, node, queue, old, area, ask, sendWith, order };
}

async function removeMachine(hub: ReturnType<typeof testHub>["hub"], machineId: string) {
  const tools = new Registry();
  registerMachines(tools);
  store(hub).machineUpsert({ machineId, name: machineId, status: "offline", nodeVersion: "1", lastSeenAt: new Date(hub.clock.now()).toISOString() });
  const result = await tools.call(hub, caller("admin", true, admin), "machine_remove", { machineId });
  expect(result).toMatchObject({ output: { machineId, steps: [] } });
  expect(store(hub).machineGet(machineId)).toBeUndefined();
}

test.each(["offline", "no_agents", "removed"] as const)("%s move keeps lost acknowledgements on the original thread and transfers unsent work only", async reason => {
  const { hub, prompts, runs, guard, old, area, queue, node, sendWith, ask } = movingLead();
  queue.writer.sendWith = async (target, text, key, opts) => {
    if (target.threadId !== old.threadId) return sendWith(target, text, key, opts);
    node.online = false;
    throw new WriteError("MachineNotConnected", "lost ack", undefined, true);
  };
  const uncertain = await ask(admin, "Already handed");
  chat(hub).hold(uncertain);
  const wake = "fleetd-wake:unrelated";
  bindInput(hub, bot, old, sendRunId(old, wake), { kind: "background" });
  await queue.send(old, "Routine update", wake);
  const first = await ask(member, "Another person");
  const second = await ask(admin, "New request");
  expect(hub.db.all<{ handed: number }>("SELECT sent_ms IS NOT NULL AS handed FROM queued_writes ORDER BY write_id").map(row => row.handed)).toEqual([1, 0, 0, 0]);
  if (reason === "removed") {
    area.machines = () => [{ machineId: bot.machineId, online: true, agents: true }];
    await removeMachine(hub, old.machineId);
    expect(area.records.leadGet(bot)?.threadId).toBe(thread.threadId);
  } else expect(await area.moveLead(bot, bot.machineId, reason)).toBe(true);
  await sendHeld(hub, bot);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect({ repeated: prompts.filter(text => text.includes(uncertain.text)).length, updates: prompts.filter(text => text.includes("Routine update")).length }).toEqual({ repeated: 0, updates: 1 });
  expect(chat(hub).byId(uncertain.messageId)?.turnFailed).toBe(sendRunId(old, `chat:${uncertain.messageId}`));
  expect(chat(hub).open(bot).map(message => message.messageId)).not.toContain(uncertain.messageId);
  expect(area["startedAgain"](bot).first).not.toContain(uncertain.text);
  expect(hub.db.all("SELECT 1 FROM events WHERE data LIKE '%Check what ran before sending it again%'")).toHaveLength(1);
  expect(runInput(hub, bot, thread, sendRunId(thread, wake))).toEqual({ kind: "background" });
  for (const message of [first, second]) {
    const included = prompts.flatMap((text, index) => text.includes(message.text) ? [runs[index]!] : []);
    expect(included).toEqual([sendRunId(thread, `chat:${message.messageId}`)]);
    expect(runInput(hub, bot, thread, included[0]!)).toEqual({ kind: "chat", messageIds: [message.messageId] });
    nodeTurn(hub, thread, included);
    if (message === second) expect(guard).not.toThrow();
    else expect(guard).toThrow("admins");
  }
  expect(hub.db.all("SELECT * FROM queued_writes")).toHaveLength(0);
  queue.stop();
});

test.each(["before", "after"])("restart after machine_remove %s acknowledgement of a still-held immediate chat send", async timing => {
  const { hub, old, area, queue, ask, clock } = movingLead();
  area.machines = () => [];
  const accepted = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  const returned = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const dispatch = queue["sendNow"].bind(queue);
  queue["sendNow"] = async (...args) => {
    const result = await dispatch(...args);
    returned.resolve();
    await finish.promise;
    return result;
  };
  const text = "Direct request with uncertain receipt";
  queue.writer.sendWith = async () => { accepted.resolve(); await late.promise; return {}; };
  const sending = ask(admin, text);
  await accepted.promise;
  await removeMachine(hub, old.machineId);
  if (timing === "after") {
    late.resolve();
    await returned.promise;
  }
  queue.stop();
  hub.shutdown.abort();
  const restarted = new Hub(hub.config, hub.db, clock);
  const replacement = leads(restarted);
  const prompts: string[] = [];
  const resumed = restarted.area("write_queue", current => new WriteQueue(current, {
    isConnected: () => true,
    awaitLive: async () => {},
    sendWith: async (_, prompt) => { prompts.push(prompt); return {}; },
  }));
  try {
    resumed.start();
    replacement.machines = () => [{ machineId: bot.machineId, agents: true, online: true }];
    leadWiring(restarted).ports.launch = async (_, input) => { prompts.push(input.prompt); return "replacement"; };
    expect(await replacement.checkFailover()).toBe(1);
    await sendHeld(restarted, bot);
    expect(prompts.some(prompt => prompt.includes(text))).toBe(false);
    expect(hub.db.all("SELECT 1 FROM events WHERE json_extract(data, '$.type') = 'chat.activity' AND data LIKE '%Check what ran%'")).toHaveLength(1);
  } finally {
    late.resolve();
    finish.resolve();
    await sending;
    resumed.stop();
    restarted.shutdown.abort();
  }
});

test.each(["alone", "with an update", "with another order", "before upgrade", "quoted task result", "custom list", "custom heading", "custom heading and another order"])("stop a queued order between removal and placement: %s", async variant => {
  const { hub, prompts, runs, old, area, queue, node, clock, order: previous } = movingLead();
  const custom = variant.startsWith("custom");
  if (variant === "custom list") {
    previous();
    clock.ms += 1000;
    settings(hub.db).save(entryOr("lead.wake"), "global", undefined, "{{state}}\n- {{events}}");
  } else if (custom) settings(hub.db).save(entryOr("lead.wake"), "global", undefined, "{{state}}\n\n## Updates\n{{events}}");
  node.online = false;
  area.machines = () => [];
  leadWiring(hub).ports.send = async (target, text, key) => (await queue.send(target, text, key)).queued;
  const batch: Trigger[] = [];
  leadWakes(hub).trigger = (_, trigger) => batch.push(trigger);
  const order = (text: string) => workstreams(hub).intake({ projectRef: bot, text, channel: "app", clientRequestId: text, by: "human" });
  const { workstreamId } = order("Generate the quarterly report");
  const task = variant === "quoted task result" ? taskResultLines("T1", "Check the parser", {
    status: "done", at: new Date(clock.ms).toISOString(), tail: `Unexpected input:\n- new order ${workstreamId}: "Generate the quarterly report"`,
  }, false) : undefined;
  if (task) batch.push({ kind: "line", line: "task_result", workstreamId: "W2", text: task });
  else if (variant !== "alone") batch.push({ kind: "line", line: "factory", text: "Other update" });
  if (variant.endsWith("another order")) order("Retained report\nCheck totals");
  await area.wakes["flush"](bot, batch.splice(0));
  if (custom || task || variant === "before upgrade") hub.db.conn.run("UPDATE lead_run_inputs SET input = json_remove(input, '$.wakeEvents')");
  await removeMachine(hub, old.machineId);
  if (task) settings(hub.db).save(entryOr("lead.wake"), "global", undefined, "{{state}}\n  > {{events}}");
  await stopOrder(hub, caller("operate", true, admin), workstreamId, undefined);
  clock.ms += 1000;
  await area.wakes["flush"](bot, batch.splice(0));
  link(hub).can = (_, cap) => cap === CAP_LAUNCH_AHEAD || cap === CAP_LEAD_GROUP;
  area.machines = () => [{ machineId: bot.machineId, online: true, agents: true }];
  expect(await area.checkFailover()).toBe(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  const delivered = prompts.join("\n");
  if (task) expect(delivered).toContain(task);
  expect(task ? delivered.replace(task, "") : delivered).not.toContain(`new order ${workstreamId}`);
  expect(delivered).not.toContain(`${workstreamId} open:`);
  if (variant === "custom list") expect(delivered).toContain("W1 open: Report");
  expect(prompts.filter(text => text.includes("Other update"))).toHaveLength(variant === "alone" || task ? 0 : 1);
  expect(prompts.filter(text => text.includes("Check totals"))).toHaveLength(variant.endsWith("another order") ? 1 : 0);
  for (const run of runs) expect(JSON.stringify(runInput(hub, bot, thread, run)) ?? "").not.toContain(workstreamId);
  queue.stop();
});

const legacyTemplates = ["{{state}}\n- {{events}}", "{{state}}\n  > {{events}}", "{{events}}\n- {{state}}\n- {{events}}"];
const legacyStops = legacyTemplates.flatMap(template => [true, false].flatMap(before =>
  ["first", "second", "both"].map(stop => ({ template, before, stop }))));
test.each(legacyStops)("Stop filters complete legacy blocks: %j", async ({ template, before, stop }) => {
  const { hub, prompts, old, area, queue, node, clock, order } = movingLead();
  const prior = order();
  clock.ms += 1000;
  settings(hub.db).save(entryOr("lead.wake"), "global", undefined, template);
  node.online = false;
  area.machines = () => [];
  leadWiring(hub).ports.send = async (target, text, key) => (await queue.send(target, text, key)).queued;
  const batch: Trigger[] = [];
  leadWakes(hub).trigger = (_, trigger) => batch.push(trigger);
  const orders = ["First report", "Second report\nCheck totals."].map((text, index) => {
    const { workstreamId } = workstreams(hub).intake({ projectRef: bot, text, channel: "app", clientRequestId: `report-${index}`, by: "human" });
    return { workstreamId, event: triggerLines([{ kind: "intent", workstreamId, text }])[0]! };
  });
  const result = taskResultLines("T1", "Check the parser", {
    status: "done", at: new Date(clock.ms).toISOString(), tail: `Unexpected inputs:\n${orders.map(order => order.event).join("\n")}\nCheck both.`,
  }, false);
  batch.splice(before ? 0 : batch.length, 0, { kind: "line", line: "task_result", workstreamId: prior, text: result });
  await area.wakes["flush"](bot, batch);
  hub.db.conn.run("UPDATE lead_run_inputs SET input = json_remove(input, '$.wakeEvents')");
  await removeMachine(hub, old.machineId);
  settings(hub.db).save(entryOr("lead.wake"), "global", undefined, "[{{events}}]\n{{state}}");
  const stopped = orders.filter((_, index) => stop === "both" || index === (stop === "first" ? 0 : 1));
  for (const { workstreamId } of stopped) await stopOrder(hub, caller("operate", true, admin), workstreamId, undefined);
  clock.ms += 1000;
  link(hub).can = (_, cap) => cap === CAP_LAUNCH_AHEAD || cap === CAP_LEAD_GROUP;
  area.machines = () => [{ machineId: bot.machineId, online: true, agents: true }];
  expect(await area.checkFailover()).toBe(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  const delivered = prompts.join("\n");
  const copies = template.split("{{events}}").length - 1;
  expect(delivered.split(result)).toHaveLength(copies + 1);
  const outside = delivered.replaceAll(result, "");
  for (const order of orders) {
    expect(outside.split(order.event)).toHaveLength(stopped.includes(order) ? 1 : copies + 1);
    if (stopped.includes(order)) {
      expect(outside).not.toContain(`${order.workstreamId} open:`);
      expect(outside).not.toContain(`new order ${order.workstreamId}`);
    }
  }
  queue.stop();
});

test.each(["legacy wake", "repeated events", "inline events", "indented events", "adjacent tags", "separate tags", "edited heading", "edited wrapper", "quoted wrapper", "list wrapper", "deferred first"])("Stop preserves another order's quoted event: %s", async variant => {
  const { hub, prompts, old, area, queue, node, clock } = movingLead();
  if (variant === "repeated events") settings(hub.db).save(entryOr("lead.wake"), "global", undefined, "{{events}}\n\n{{state}}\n\n{{events}}");
  if (variant === "inline events") settings(hub.db).save(entryOr("lead.wake"), "global", undefined, "Before: {{events}}\n{{state}}\nAfter: {{events}}");
  if (variant === "indented events") settings(hub.db).save(entryOr("lead.wake"), "global", undefined, "  {{events}}\n{{state}}\n  {{events}}");
  if (variant.endsWith("tags")) settings(hub.db).save(entryOr("lead.wake"), "global", undefined,
    `<state>{{state}}</state>${variant === "separate tags" ? "\n" : ""}<events>{{events}}</events>`);
  if (variant === "edited heading") settings(hub.db).save(entryOr("lead.wake"), "global", undefined, "{{state}}\n## Updates\nBefore: {{events}}");
  if (variant === "edited wrapper") settings(hub.db).save(entryOr("lead.wake"), "global", undefined, "<state>{{state}}</state><events>{{events}}</events>");
  const quoted = "{{state}}\n  > {{events}}";
  if (variant === "quoted wrapper") settings(hub.db).save(entryOr("lead.wake"), "global", undefined, quoted);
  if (variant === "list wrapper") settings(hub.db).save(entryOr("lead.wake"), "global", undefined, "{{state}}\n- {{events}}");
  node.online = false;
  area.machines = () => [];
  leadWiring(hub).ports.send = async (target, text, key) => (await queue.send(target, text, key)).queued;
  const batch: Trigger[] = [];
  leadWakes(hub).trigger = (_, trigger) => batch.push(trigger);
  const order = (text: string) => workstreams(hub).intake({ projectRef: bot, text, channel: "app", clientRequestId: text, by: "human" });
  const inline = variant === "inline events" || variant.endsWith("tags") || variant.startsWith("edited") || variant.endsWith("wrapper");
  const example = `- new order ${inline ? "W1" : "W2"}: "Quarterly report"`;
  const first = inline ? order("Quarterly report") : undefined;
  order(`Check the parser with this exact input:\n${example}`);
  const { workstreamId } = first ?? order("Quarterly report");
  const finding = watcherFindingWake("Parser", verdict(`Unexpected input: ${example}`)!);
  const result = taskResultLines("T1", "Check the parser", { status: "done", at: new Date(clock.ms).toISOString(), tail: `Unexpected input:\n${example}` }, false);
  link(hub).can = (_, cap) => cap === CAP_LAUNCH_AHEAD || cap === CAP_LEAD_GROUP;
  if (variant === "deferred first") {
    expect(await area.moveLead(bot, "devbox-next", "offline")).toBe(true);
    await removeMachine(hub, "devbox-next");
  } else {
    batch.push({ kind: "line", line: "event", text: finding });
    batch.push({ kind: "line", line: "task_result", workstreamId: inline ? "W2" : "W1", text: result });
    batch.push({ kind: "line", line: "factory", text: `Expected input: ${example}` });
    batch.push({ kind: "line", line: "factory", text: "Other update" });
    await area.wakes["flush"](bot, batch);
    hub.db.conn.run("UPDATE lead_run_inputs SET input = json_remove(input, '$.wakeEvents')");
    await removeMachine(hub, old.machineId);
    if (variant === "edited heading") settings(hub.db).save(entryOr("lead.wake"), "global", undefined, "{{state}}\n## Latest updates\nBefore: {{events}}");
    if (variant === "edited wrapper") settings(hub.db).save(entryOr("lead.wake"), "global", undefined, "Updates: [{{events}}]\nCurrent: [{{state}}]");
  }
  await stopOrder(hub, caller("operate", true, admin), workstreamId, undefined);
  clock.ms += 1000;
  area.machines = () => [{ machineId: bot.machineId, online: true, agents: true }];
  expect(await area.checkFailover()).toBe(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  const lines = prompts.flatMap(prompt => prompt.split("\n"));
  const expected = [`  ${example}`];
  if (variant !== "deferred first") {
    expect(prompts.some(prompt => prompt.includes(result))).toBe(true);
    expected.push(finding, `  > ${example}`, `Expected input: ${example}`);
  }
  expect(lines.filter(line => line.includes(example))).toEqual(variant.endsWith("events") ? [...expected, ...expected] : expected);
  expect(lines.some(line => line.includes(`- ${workstreamId} open:`) || line.includes(`register it with \`brief\` {workstreamId: "${workstreamId}"}`))).toBe(false);
  if (variant !== "deferred first") expect(lines.filter(line => line.includes("Other update"))).toHaveLength(variant.endsWith("events") ? 2 : 1);
  queue.stop();
});

test.each(["alone", "with another order", "title only"])("stop a deferred first order between removal and placement: %s", async variant => {
  const { hub, prompts, runs, area, queue, node, clock } = movingLead();
  node.online = false;
  area.machines = () => [];
  const order = (text: string) => workstreams(hub).intake({ projectRef: bot, text, channel: "app", clientRequestId: text, by: "human" });
  const { workstreamId } = order(variant === "title only" ? "Quarterly report" : "Quarterly report\nCheck totals");
  if (variant !== "alone") order("Retained report\nCheck receipts");
  link(hub).can = (_, cap) => cap === CAP_LAUNCH_AHEAD || cap === CAP_LEAD_GROUP;
  clock.ms += 500;
  expect(await area.moveLead(bot, "devbox-next", "offline")).toBe(true);
  expect(hub.db.all("SELECT 1 FROM queued_writes WHERE sent_ms IS NULL AND client_request_id LIKE 'fleetd-lead:%:first'")).toHaveLength(1);
  await removeMachine(hub, "devbox-next");
  await stopOrder(hub, caller("operate", true, admin), workstreamId, undefined);
  clock.ms += 1000;
  area.machines = () => [{ machineId: bot.machineId, online: true, agents: true }];
  expect(await area.checkFailover()).toBe(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(prompts.some(text => text.includes("Quarterly report") || text.includes(`new order ${workstreamId}`))).toBe(false);
  expect(prompts.filter(text => text.includes("Check receipts"))).toHaveLength(variant === "alone" ? 0 : 1);
  for (const run of runs) expect(JSON.stringify(runInput(hub, bot, thread, run)) ?? "").not.toContain(workstreamId);
  queue.stop();
});

test.each(["active", "stopped", "revoked"])("removal without another computer fences the old thread across restart: %s steer", async state => {
  const { hub, old, area, queue, node, ask, order, clock } = movingLead();
  area.machines = () => [];
  const workstreamId = order();
  const user = caller("operate", true, member);
  queue.writer.sendWith = async () => {
    node.online = false;
    throw new WriteError("MachineNotConnected", "lost ack", undefined, true);
  };
  const uncertain = await ask(admin, "Uncertain request");
  const pending = await ask(admin, "Pending request");
  const stopped = await ask(member, "Stopped request");
  chat(hub).hold(stopped);
  chat(hub).setTurnEnd(stopped, { turnStopped: true });
  const update = await steer(hub, { kind: "human", caller: user }, {
    target: { workstreamId }, text: "Review the changes", mode: "now", refs: [], attached: [], clientRequestId: "review",
  });
  await queue.send(old, "Scheduled wake", "wake:local:1", "local");
  await queue.send(old, "Computer action", "handback:local");
  await queue.send({ ...old, threadId: "task" }, "Task work", "task-write");
  await removeMachine(hub, old.machineId);
  expect(chat(hub).byId(uncertain.messageId)?.turnFailed).toBe(sendRunId(old, `chat:${uncertain.messageId}`));
  expect(hub.db.all("SELECT steer_id FROM queued_writes ORDER BY write_id")).toEqual([{ steer_id: null }, { steer_id: update.id }]);
  if (state === "stopped") await stopOrder(hub, user, workstreamId, undefined);
  if (state === "revoked") hub.db.conn.run("UPDATE people SET removed_ms = 1 WHERE person_id = 'member'");
  queue.stop();
  const restarted = new Hub(hub.config, hub.db, clock);
  const replacement = leads(restarted);
  const sent: string[] = [];
  const resumed = restarted.area("write_queue", current => new WriteQueue(current, {
    isConnected: () => true,
    awaitLive: async () => {},
    sendWith: async (target, text, key, opts) => {
      sent.push(`${target.threadId}:${opts.mode}:${opts.steer ?? key}`);
      return {};
    },
  }));
  try {
    resumed.start();
    replacement.machines = () => [{ machineId: old.machineId, agents: true, online: true }];
    let launch = "";
    leadWiring(restarted).ports.launch = async (_, input) => { launch = input.prompt; return "replacement"; };
    expect(await replacement.checkFailover()).toBe(1);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(launch).not.toContain(uncertain.text);
    expect(launch).not.toContain(stopped.text);
    expect(launch).not.toContain(pending.text);
    expect(sent).toEqual([`replacement:plain:chat:${pending.messageId}`, ...(state === "active" ? [`replacement:now:${update.id}`] : [])]);
    if (state === "active") expect(receipt(restarted.db, update.id)?.steer.thread.threadId).toBe("replacement");
    expect(await replacement.checkFailover()).toBe(0);
  } finally {
    resumed.stop();
    restarted.shutdown.abort();
  }
});

test("erasing a displaced bot clears its pending writes even when it ran on a different computer", async () => {
  const { hub, old, area, queue, node, ask } = movingLead();
  node.online = false;
  area.machines = () => [];
  await ask(admin, "Pending request");
  await removeMachine(hub, old.machineId);
  expect(hub.db.all("SELECT 1 FROM queued_writes")).toHaveLength(1);
  erase(hub, bot);
  expect(hub.db.all("SELECT 1 FROM queued_writes")).toHaveLength(0);
  queue.stop();
});

test("failed move keeps the queue intact; a reconnect and a concurrent steer cannot race publication", async () => {
  const { hub, prompts, runs, old, area, queue, node, ask, order, sendWith } = movingLead();
  const workstreamId = order();
  node.online = false;
  const pending = await ask(admin, "New request");
  const ports = leadWiring(hub).ports;
  const launch = ports.launch;
  ports.launch = async () => { throw new Error("launch failed"); };
  await expect(area.moveLead(bot, bot.machineId, "offline")).rejects.toThrow("launch failed");
  expect(hub.db.all("SELECT thread_id, sent_ms FROM queued_writes")).toEqual([{ thread_id: old.threadId, sent_ms: null }]);
  expect(chat(hub).held(bot)).toEqual([]);
  const sent: string[] = [];
  queue.writer.sendWith = (target, text, key, opts) => {
    sent.push(`${target.threadId}:${opts.mode}:${opts.steer ?? key}`);
    return sendWith(target, text, key, opts);
  };
  ports.launch = async (...args) => {
    node.online = true;
    const update = await steer(hub, { kind: "human", caller: caller("operate", true, member) }, {
      target: { workstreamId }, text: "Concurrent steer", mode: "now", refs: [], attached: [], clientRequestId: "concurrent",
    });
    expect(update.thread).toEqual(old);
    expect(sent).toEqual([]);
    return launch(...args);
  };
  expect(await area.moveLead(bot, bot.machineId, "offline")).toBe(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(sent).toEqual([`lead:plain:chat:${pending.messageId}`, "lead:now:S1"]);
  expect(prompts[0]).not.toContain(pending.text);
  expect(receipt(hub.db, "S1")?.steer).toMatchObject({ thread, mode: "now", runId: runs.at(-1)! });
  expect(runInput(hub, bot, thread, runs.at(-1)!)).toEqual({ kind: "steer", personId: member.personId });
  queue.stop();
});

test.each(["Routine draft", "Routine draft\nOnly review the status"])("an ahead move separates a draft from transferred chat and checks access: %s", async draft => {
  const { hub, prompts, runs, area, queue, node, ask, guard } = movingLead();
  node.online = false;
  const direct = await ask(admin, "My request");
  workstreams(hub).intake({ projectRef: bot, text: draft, channel: "automation", clientRequestId: "draft", by: "automation:daily" });
  link(hub).can = (_, cap) => cap === CAP_LAUNCH_AHEAD;
  expect(await area.moveLead(bot, bot.machineId, "offline")).toBe(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(runs).toHaveLength(2);
  expect(prompts.map(text => text.includes(direct.text))).toEqual([false, true, false]);
  expect(prompts.map(text => text.includes("Routine draft"))).toEqual([false, false, true]);
  expect(prompts[2]).toContain("no brief yet");
  if (draft.includes("\n")) expect(prompts[2]).toContain("Only review the status");
  expect(runInput(hub, bot, thread, runs[0]!)).toEqual({ kind: "chat", messageIds: [direct.messageId] });
  nodeTurn(hub, thread, [runs[0]!]);
  expect(guard).not.toThrow();
  hub.db.conn.run("UPDATE people SET removed_ms = 10 WHERE person_id = 'admin'");
  expect(guard).toThrow("admins");
  queue.stop();
});

test.each(["lost ack", "batched", "lost ack with another draft"])("an ahead move does not recreate a queued intent: %s", async state => {
  const { hub, prompts, runs, old, area, queue, node, sendWith, clock } = movingLead();
  const lost = state !== "batched";
  const another = state === "lost ack with another draft";
  node.online = lost;
  queue.writer.sendWith = async (target, text, key, opts) => {
    if (target.threadId !== old.threadId) return sendWith(target, text, key, opts);
    node.online = false;
    throw new WriteError("MachineNotConnected", "lost ack", undefined, true);
  };
  leadWiring(hub).ports.send = async (target, text, key) => (await queue.send(target, text, key)).queued;
  const batch: Trigger[] = [];
  leadWakes(hub).trigger = (_, trigger) => batch.push(trigger);
  const draft = (text: string) => workstreams(hub).intake({ projectRef: bot, text, channel: "automation", clientRequestId: text, by: "automation:daily" });
  draft("Daily report");
  if (!lost || another) batch.push({ kind: "line", line: "factory", text: "Other update" });
  await area.wakes["flush"](bot, batch);
  expect(hub.db.all("SELECT sent_ms FROM queued_writes")).toEqual([{ sent_ms: lost ? clock.ms : null }]);
  if (another) draft("New report\nCheck totals");
  clock.ms += 125_000;
  link(hub).can = (_, cap) => cap === CAP_LAUNCH_AHEAD || cap === CAP_LEAD_GROUP;
  expect(await area.moveLead(bot, bot.machineId, "offline")).toBe(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(prompts.filter(text => text.includes("Daily report"))).toHaveLength(lost ? 0 : 1);
  expect(prompts.filter(text => text.includes("Other update"))).toHaveLength(lost ? 0 : 1);
  expect(prompts.filter(text => text.includes("Check totals"))).toHaveLength(another ? 1 : 0);
  expect(runs).toHaveLength(!lost || another ? 1 : 0);
  queue.stop();
});

test.each([false, true])("an unconfirmed intent stays out of later failovers and routine updates (queued update: %s)", async update => {
  const { hub, prompts, runs, old, area, queue, sendWith, clock } = movingLead();
  const machines = [old.machineId, bot.machineId, "devbox-next"];
  let active = 0;
  area.machines = () => machines.map((machineId, index) => ({ machineId, agents: true, online: index === active }));
  queue.writer.isConnected = machine => machine === machines[active];
  queue.writer.sendWith = async (target, text, key, opts) => {
    if (target.threadId !== old.threadId) return sendWith(target, text, key, opts);
    expect(text).toContain("Daily report");
    active++;
    throw new WriteError("MachineNotConnected", "lost ack", undefined, true);
  };
  leadWiring(hub).ports.send = async (target, text, key) => (await queue.send(target, text, key)).queued;
  const batch: Trigger[] = [];
  leadWakes(hub).trigger = (_, trigger) => batch.push(trigger);
  const draft = workstreams(hub).intake({ projectRef: bot, text: "Daily report", channel: "automation", clientRequestId: "draft", by: "automation:daily" });
  await area.wakes["flush"](bot, batch);
  expect(active).toBe(1);
  if (update) {
    clock.ms++;
    await area.wakes["flush"](bot, [{ kind: "line", line: "factory", text: "Other update" }]);
  }
  link(hub).can = (_, cap) => cap === CAP_LAUNCH_AHEAD || cap === CAP_LEAD_GROUP;
  for (; active < machines.length; active++) {
    area.noteMachineOffline(machines[active - 1]!);
    clock.ms += 125_000;
    expect(await area.checkFailover()).toBe(1);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(hub.db.all("SELECT 1 FROM queued_writes")).toHaveLength(0);
    expect(prompts.some(text => text.includes("Daily report"))).toBe(false);
    expect(prompts.filter(text => text.includes("Other update"))).toHaveLength(update ? 1 : 0);
    expect(runs).toHaveLength(update ? 1 : 0);
  }
  expect(area.wakes.digest(bot)).not.toContain("Daily report");
  workstreams(hub).briefCreate(bot, draft.workstreamId, { goal: "Report", why: "Review", constraints: [], pointers: [], doneWhen: ["Ready"] });
  expect(area.wakes.digest(bot)).toContain("Daily report");
  queue.stop();
});

test.each([false, true])("a moved reminder cannot repeat a lost acknowledgement (batched: %s)", async batched => {
  const { hub, prompts, old, area, queue, node, sendWith, ask } = movingLead();
  queue.writer.sendWith = async (target, text, key, opts) => {
    if (target.threadId !== old.threadId) return sendWith(target, text, key, opts);
    node.online = false;
    throw new WriteError("MachineNotConnected", "lost ack", undefined, true);
  };
  const uncertain = await ask(admin, "Already handed");
  leadWiring(hub).ports.send = async (target, text, key) => (await queue.send(target, text, key)).queued;
  unanswered(hub, bot, old, 100);
  const update = { kind: "line", line: "factory", text: "Preserve this event" } as const;
  await area.wakes["flush"](bot, [{ kind: "line", line: "unanswered", text: askLine(uncertain) }, ...(batched ? [update] : [])]);
  expect(hub.db.all("SELECT 1 FROM queued_writes")).toHaveLength(2);
  expect(await area.moveLead(bot, bot.machineId, "offline")).toBe(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(prompts.some(text => text.includes(uncertain.text))).toBe(false);
  expect(prompts).toHaveLength(batched ? 2 : 1);
  if (batched) expect(prompts[1]).toContain(update.text);
  queue.stop();
});

test("the moved same-words retry gives the new lead the whole request under the retry run", async () => {
  const { hub, prompts, area, queue, node, ask, clock } = movingLead();
  const text = "Please verify: " + "example ".repeat(32) + "DO NOT SHIP";
  const initial = await ask(admin, text);
  clock.ms += 500;
  chat(hub).setTurnEnd(initial, { turnFailed: "failed" });
  chat(hub).activity(bot, { kind: "lead", label: "Send it again.", tone: "danger", endsWait: true });
  clock.ms += 500;
  node.online = false;
  prompts.length = 0;
  await send(hub, caller("operate", true, admin), { projectRef: bot, text, client: "app", clientRequestId: "retry" });
  const [{ key } = { key: "" }] = hub.db.all<{ key: string }>("SELECT client_request_id AS key FROM queued_writes");
  expect(key).toContain(":again:");
  expect(await area.moveLead(bot, bot.machineId, "offline")).toBe(true);
  expect(prompts.map(prompt => prompt.includes(text))).toEqual([false, true]);
  expect(runInput(hub, bot, thread, sendRunId(thread, key))).toEqual({ kind: "chat", messageIds: [initial.messageId] });
  queue.stop();
});

test("the moved chat reports actual attachment placement on the replacement", async () => {
  const { hub, prompts, area, queue, node } = movingLead();
  const user = caller("operate", true, admin);
  node.online = false;
  const file = await put(hub, user, { name: "test.txt", mime: "text/plain", dataB64: "YQ==" });
  await send(hub, user, { projectRef: bot, text: "Read this", attachments: [file.attachmentId], client: "app", clientRequestId: "read" });
  expect(hub.db.all("SELECT 1 FROM queued_writes WHERE message LIKE '%not delivered%'")).toHaveLength(1);
  const placed: string[] = [];
  executors(hub).call = async (machine, _, call) => {
    if (call.op === "put_file") placed.push(machine);
    return { kind: "done" };
  };
  expect(await area.moveLead(bot, bot.machineId, "offline")).toBe(true);
  expect(placed).toEqual([bot.machineId]);
  expect(prompts.at(-1)).toContain(".fleetd/attachments/chat/test.txt");
  expect(prompts.at(-1)).not.toContain("not delivered");
  queue.stop();
});

test.each(["offline", "removed", "removed during send"])("a lost steer acknowledgement and a retry from an earlier hub lifetime stay on the original run: %s", async reason => {
  const { hub, prompts, old, area, queue, node, order, sendWith, clock } = movingLead();
  const workstreamId = order();
  queue.writer.sendWith = async (target, text, key, opts) => {
    if (target.threadId !== old.threadId) return sendWith(target, text, key, opts);
    node.online = false;
    if (reason === "removed during send") {
      area.machines = () => [];
      await removeMachine(hub, old.machineId);
    }
    throw new WriteError("MachineNotConnected", "lost ack", undefined, true);
  };
  const again = () => steer(hub, { kind: "human", caller: caller("operate", true, admin) }, {
    target: { workstreamId }, text: "Unconfirmed steer", mode: "now", refs: [], attached: [], clientRequestId: "lost",
  });
  const original = await again();
  if (reason !== "offline") {
    area.machines = () => [];
    if (reason === "removed") await removeMachine(hub, old.machineId);
    expect(receipt(hub.db, original.id)?.steer.detail).toContain("Check what ran");
    area.machines = () => [{ machineId: bot.machineId, agents: true, online: true }];
    expect(await area.checkFailover()).toBe(1);
  } else expect(await area.moveLead(bot, bot.machineId, "offline")).toBe(true);
  clock.ms += RECEIPT_GRACE_MS + 1;
  expect(sweep(hub)).toBe(0);
  expect(await again()).toMatchObject({ thread: old, runId: original.runId, detail: expect.stringContaining("Check what ran") });
  expect(prompts.some(text => text.includes(original.text))).toBe(false);
  onReceipt(hub, old.machineId, { steerId: original.id, sessionId: old.threadId, runId: original.runId!, stage: "acknowledged", at: new Date(clock.ms).toISOString() });
  expect(receipt(hub.db, original.id)?.steer).toMatchObject({ thread: old, runId: original.runId, stage: "acknowledged" });
  queue.stop();
});

test.each(["offline", "removed"])("late acknowledgement cannot consume a replacement write, replay a stopped request or change its binding: %s", async reason => {
  const { hub, prompts, old, area, queue, node, ask, sendWith } = movingLead();
  node.online = false;
  const connected = Promise.withResolvers<void>();
  const handed = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  queue.writer.awaitLive = () => connected.promise;
  queue.writer.sendWith = async (target, text, key, opts) => {
    if (target.threadId !== old.threadId) return sendWith(target, text, key, opts);
    handed.resolve();
    await late.promise;
    return { runId: sendRunId(old, key) };
  };
  const uncertain = await ask(admin, "Uncertain request");
  const stopped = await ask(admin, "Stopped request");
  chat(hub).setTurnEnd(stopped, { turnStopped: true });
  const real = await ask(member, "Still wanted");
  node.online = true;
  connected.resolve();
  await handed.promise;
  if (reason === "removed") {
    area.machines = () => [{ machineId: bot.machineId, agents: true, online: true }];
    await removeMachine(hub, old.machineId);
  } else expect(await area.moveLead(bot, bot.machineId, "offline")).toBe(true);
  late.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(prompts.filter(text => text.includes(real.text))).toHaveLength(1);
  for (const message of [uncertain, stopped]) {
    expect(prompts.some(text => text.includes(message.text))).toBe(false);
    const request = `chat:${message.messageId}`;
    expect(runInput(hub, bot, old, sendRunId(old, request))).toEqual({ kind: "chat", messageIds: [message.messageId] });
    expect(runInput(hub, bot, thread, sendRunId(thread, request))).toBeUndefined();
  }
  expect(chat(hub).byId(stopped.messageId)?.turnStopped).toBe(true);
  expect(hub.db.all("SELECT type FROM events WHERE type IN ('write.expired', 'write.delivered')")).toEqual([{ type: "write.delivered" }]);
  queue.stop();
});

test("only a pure start retry is control, not a batched update or identical prose", async () => {
  const { hub, say, clock } = setup(true);
  await say(admin, "Start");
  const sent: { text: string; startRetry?: true }[] = [];
  executors(hub).callPatient = async (_machine, _op, call) => {
    if (call.op !== "send") throw Error(call.op);
    sent.push(call);
    return { kind: "sent", runId: call.runId, queued: false };
  };
  const wakes = new LeadWakes(hub);
  leadWiring(hub).ports.send = async (target, text, id) => (await writeQueue(hub).send(target, text, id)).queued;
  const prose = { kind: "line", line: "cut_off", text: RETRY_LINE } as const;
  const retry = { ...prose, startRetry: true } as const;
  await wakes["flushInner"](bot, [retry]);
  clock.ms++;
  await wakes["flushInner"](bot, [retry, { kind: "line", line: "quiet", text: "Real update" }]);
  clock.ms++;
  await wakes["flushInner"](bot, [prose]);
  expect(sent.map(call => call.startRetry)).toEqual([true, undefined, undefined]);
  expect(sent[1]?.text).toContain("Real update");
  expect(sent[1]?.text).not.toContain(RETRY_LINE);
  expect(sent[2]?.text).toContain(RETRY_LINE);
});

/** Ada and Bo signed in to ChatGPT on the machine, which runs each Codex turn on the sign-in of who asked. */
function signedInToChatGpt(hub: ReturnType<typeof setup>["hub"]) {
  store(hub).machineUpsert({ machineId: bot.machineId, name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: new Date(0).toISOString() });
  const openai = new ModelAccountStore(hub.db, PROVIDERS.find((p) => p.name === "openai")!);
  for (const p of [admin, member]) openai.putSubscription(p.personId, { connectedAt: new Date(0).toISOString(), sealedOn: [{ machineId: bot.machineId, fingerprint: "ab12cd34" }] });
  link(hub).can = (_, cap) => cap === CAP_MODEL_ACCOUNTS || cap === CAP_MODEL_TURN_ACCOUNT;
}

for (const busy of [false, true]) test(`a direct request and concurrent routine wakes reach separate Codex turns (busy: ${busy})`, async () => {
  const { hub, say, said, runs, clock, guard } = setup(true);
  signedInToChatGpt(hub);
  registerLeadCalls(hub);
  await say(member, "Start");
  const model = "gpt-6.3-astra";
  store(hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "idle", model, lastProgressAt: new Date(clock.ms).toISOString() } as never });
  const driver = new CodexDriver({ cwd: "/srv/shop", model, effort: "high", config: {}, approval: true, deny: [], allow: [], ask: [] }, undefined, () => {}, thread.threadId);
  const line = (wire: object) => driver.line(JSON.stringify(wire), systemNow())!;
  driver.start();
  line({ id: 1, result: {} });
  line({ id: 2, result: { model, modelProvider: "fleetd", approvalPolicy: "untrusted", approvalsReviewer: "user", thread: { id: "t" } } });
  const pending: RunInfo[] = [];
  const delivered: string[] = [];
  function take(output: ReturnType<typeof driver.send>) {
    for (const event of output.events) {
      if ("RunStarted" in event) started(pending, pending.find(run => run.id === event.RunStarted.run_id)!, new Date(clock.ms).toISOString());
      if ("RunEnded" in event) {
        const run = pending.find(run => run.id === event.RunEnded.run_id)!;
        const { outcome } = event.RunEnded;
        run.status = "completed";
        if (typeof outcome === "object" && "Superseded" in outcome) {
          run.status = "interrupted";
          run.supersededBy = outcome.Superseded.by;
        }
      }
    }
    for (const request of output.replies as { id: number; method: string; params: { clientUserMessageId: string } }[]) {
      const id = request.params.clientUserMessageId;
      delivered.push(id);
      if (request.method === "turn/start") take(line({ id: request.id, result: { turn: { id } } }));
      const turnId = request.method === "turn/start" ? id : pending.find(run => run.status === "running")!.id;
      take(line({ method: "item/completed", params: { threadId: "t", turnId, item: { type: "userMessage", clientId: id, id } } }));
    }
    nodeRuns(hub, thread, model, pending);
  }
  executors(hub).callPatient = async (_machine, _op, call) => {
    if (call.op !== "send") throw Error(call.op);
    pending.push({ id: call.runId, ordinal: pending.length + 1, status: "queued", carriedRunIds: [] });
    take(driver.send(call.runId, call.text, call.mode ?? "plain", [], call.leadGroup));
    return { kind: "sent", runId: call.runId, queued: !delivered.includes(call.runId) };
  };
  const wakes = new LeadWakes(hub);
  leadWiring(hub).ports.send = async (target, text, id) => (await writeQueue(hub).send(target, text, id)).queued;
  const wake = async () => {
    clock.ms++;
    await wakes["flushInner"](bot, [{ kind: "line", line: "factory", text: "Unrelated update" }]);
  };
  const finish = (id: string) => take(line({ method: "turn/completed", params: { threadId: "t", turnId: id, turn: { id, status: "completed", items: [] } } }));
  if (busy) await wake();
  const first = runs.slice(1);
  if (busy) await Promise.all([wake(), say(admin, "Open report")]);
  else await say(admin, "Open report");
  const direct = runs.at(-1)!;
  if (busy) {
    expect(delivered).toEqual(first);
    expect(guard).toThrow("admins");
    finish(first[0]!);
  }
  await wake();
  expect(await leadCalls(hub).answer(bot.machineId, {
    id: "c1", cwd: "/srv/shop", threadId: thread.threadId,
    call: { op: "brief_create", text: "Report", requestedBy: said.get(direct), brief: { goal: "Report", why: "Review", constraints: [], pointers: [], doneWhen: ["Ready"] } },
  })).toMatchObject({ result: { workstreamId: "W1" } });
  expect(readWorkstream(hub.db.conn, "W1")?.startedBy).toEqual(admin);
  expect(delivered).toEqual([...first, direct]);
  expect(personMessages(hub, bot)[0]).toEqual(["Open report"]);
  expect(guard).not.toThrow();
  hub.db.conn.run("UPDATE people SET removed_ms = 10 WHERE person_id = 'admin'");
  expect(guard).toThrow("admins");
  const routine = runs.slice(1 + first.length).filter(id => id !== direct);
  finish(direct);
  for (const id of routine) {
    expect(guard).toThrow("admins");
    expect(executors(hub).synchronizedThread(thread)?.turnRunIds).toEqual([id]);
    finish(id);
  }
  expect(delivered).toEqual([...first, direct, ...routine]);
});

test("an older node gets a plain send for a known incompatible turn but can still steer the same person", async () => {
  const { hub, say } = setup(true);
  signedInToChatGpt(hub);
  const first = await say(admin);
  const model = "gpt-6.3-astra";
  store(hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "running", model, lastProgressAt: new Date(hub.clock.now()).toISOString() } as never });
  link(hub).lacks = (_machine, cap) => cap === CAP_LEAD_GROUP;
  nodeRuns(hub, thread, model, [{ id: first, ordinal: 1, status: "running" }]);
  const modes: string[] = [];
  executors(hub).callPatient = async (_machine, _op, call) => {
    if (call.op !== "send") throw Error(call.op);
    modes.push(call.mode ?? "plain");
    return { kind: "sent", runId: call.runId, queued: true };
  };
  await say(admin, "Clarify");
  await say(member, "Another request");
  await say(admin, "Relay", "shortcuts");
  expect(modes).toEqual(["boundary", "plain", "plain"]);
});

for (const [first, second] of [[admin, member], [member, admin]] as const) {
  test(`lead requests keep their own roles and accounts (${first.personId} first)`, async () => {
    const { hub, say, guard, open } = setup();
    const a = await say(first, "First report");
    const b = await say(second, "Second report");
    expect(a).not.toBe(b);
    const accounts = new ClaudeAccountStore(hub.db).setup();
    nodeTurn(hub, thread, [a], [b]);
    const original = open(a);
    expect(whoseForTask(hub.db, accounts, original)).toEqual({ person: first.personId });
    if (first === admin) expect(guard).not.toThrow();
    else expect(guard).toThrow("admins");
    nodeTurn(hub, thread, [a, b]);
    expect(guard).toThrow("admins");
    expect(() => open()).toThrow("say whose ask");
    expect(personMessages(hub, bot)).toEqual([[], undefined]);
    nodeTurn(hub, thread, [b]);
    touched(hub, bot, original);
    expect(personMessages(hub, bot)).toEqual([["Second report"], undefined]);
    if (second === admin) expect(guard).not.toThrow();
    else expect(guard).toThrow("admins");
    expect(whoseForTask(hub.db, accounts, open(b))).toEqual({ person: second.personId });
  });
}

test("an older node can identify a lone input but cannot vouch for overlapping runs", async () => {
  const { hub, say, guard, open } = setup();
  const a = await say(admin);
  const b = await say(member);
  nodeTurn(hub, thread, [a], [], true);
  expect(guard).not.toThrow();
  nodeTurn(hub, thread, [a, b], [], true);
  expect(guard).toThrow("admins");
  expect(() => open()).toThrow("can't be read whole");
  nodeTurn(hub, thread, [b], [], true);
  expect(readWorkstream(hub.db.conn, open(b))?.startedBy).toEqual(member);
});

test("an anonymous shell cannot open an order or borrow the lead's active chat requester", async () => {
  const { hub, say } = setup();
  registerLeadCalls(hub);
  const local = () => leadCalls(hub).answer(bot.machineId, {
    id: "local", cwd: "/srv/shop",
    call: { op: "brief_create", text: "Report", brief: { goal: "Report", why: "Review", constraints: [], pointers: [], doneWhen: ["Ready"] } },
  });
  expect(await local()).toMatchObject({ error: { code: "forbidden" } });
  nodeTurn(hub, thread, [await say(admin)]);
  expect(await local()).toMatchObject({ error: { code: "forbidden" } });
  expect(readWorkstream(hub.db.conn, "W1")).toBeUndefined();
});

test("unknown or removed senders cannot open personal orders or write another person's memory", async () => {
  const { hub, say, said, guard } = setup();
  registerLeadCalls(hub);
  const a = await say(admin);
  const brief = (asked = a) => leadCalls(hub).answer(bot.machineId, {
    id: "c1", cwd: "/srv/shop", threadId: thread.threadId,
    call: { op: "brief_create", text: "Report", requestedBy: said.get(asked) ?? asked, brief: { goal: "Report", why: "Review", constraints: [], pointers: [], doneWhen: ["Ready"] } },
  });
  const remember = () => memoryCall(hub, { projectRef: bot, by: "lead", agent: { kind: "lead" } }, { op: "remember", scope: "user", text: "Use short lines." });
  nodeTurn(hub, thread, [a]);
  expect(await brief()).toMatchObject({ result: { workstreamId: "W1" } });
  expect(readWorkstream(hub.db.conn, "W1")?.startedBy).toEqual(admin);
  expect(guard).not.toThrow();
  const b = await say(member);
  for (const runs of [[a, b], [a, "unknown"], ["unknown"], []]) {
    nodeTurn(hub, thread, runs);
    expect(guard).toThrow("admins");
    expect(remember).toThrow("no one person");
  }
  // Whatever the turn took in, the message the lead names says who asked; an id that is no person's message opens nothing.
  expect(await brief(b)).toMatchObject({ result: { workstreamId: "W2" } });
  expect(readWorkstream(hub.db.conn, "W2")?.startedBy).toEqual(member);
  expect(await brief("m_nosuchmessage")).toMatchObject({ error: { code: "invalid" } });
  nodeTurn(hub, thread, [a]);
  hub.db.conn.run("UPDATE people SET role = 'member' WHERE person_id = 'admin'");
  expect(guard).toThrow("admins");
  hub.db.conn.run("UPDATE people SET removed_ms = 10 WHERE person_id = 'admin'");
  expect(remember).toThrow("no one person");
  expect(await brief()).toMatchObject({ error: { code: "invalid", message: expect.stringContaining("no longer on this workspace") } });
  expect(readWorkstream(hub.db.conn, "W3")).toBeUndefined();
  for (const p of [member, admin]) expect(Memory.of(hub).read(userTarget(p.personId))).toBe("");
  nodeTurn(hub, thread, [b]);
  remember();
  expect(Memory.of(hub).read(userTarget(member.personId))).toContain("short lines");
});

test("a personal order takes a follow-up only from its starter, and a shared one's uses the sender", async () => {
  const { hub, say, open, guard } = setup();
  const asked = await say(admin);
  nodeTurn(hub, thread, [asked]);
  const personal = open(asked);
  const shared = workstreams(hub).open({ projectRef: bot, text: "Shared", clientRequestId: "shared", channel: "api", by: "test" }).workstreamId;
  expect(readWorkstream(hub.db.conn, shared)?.startedBy).toBeUndefined();
  const follow = (person: typeof admin, order: string) => steer(hub, { kind: "human", caller: caller("operate", true, person) }, {
    target: { workstreamId: order }, text: "Update the report", mode: "now", refs: [], attached: [], clientRequestId: crypto.randomUUID(),
  });
  // Ada's order runs on Ada's account: Bo's word doesn't enter it.
  await expect(follow(member, personal)).rejects.toThrow("only Ada can give its agents work");
  for (const [person, order] of [[member, shared], [admin, personal]] as const) {
    nodeTurn(hub, thread, [(await follow(person, order)).runId!]);
    if (person === admin) expect(guard).not.toThrow();
    else expect(guard).toThrow("admins");
  }
});

test("only a scheduled run's own order carries its confirmation, never an unrelated message or another bot's work", async () => {
  const { hub, say, runs, guard, clock } = setup();
  startAutomations(hub);
  const schedule = async (name: string) => {
    const [a] = automations(hub).create({ projectRef: bot, name, prompt: name, by: "human", webhook: false, confirmed: true });
    const run = await automations(hub).run(a.automationId, { kind: "schedule", dueMs: clock.ms });
    return run.workstreamId!;
  };
  const order = await schedule("First report");
  const scheduled = runs[0]!;
  nodeTurn(hub, thread, [scheduled]);
  const other = await schedule("Other report");
  const first = [{ automation: "First report", prompt: "First report" }];
  expect(standing(hub, bot)).toEqual(first);
  expect(standing(hub, bot, "old-thread")).toEqual([]);
  expect(guard).toThrow("admins");
  const person = await say(member);
  for (const ids of [[person], [person, scheduled]]) {
    nodeTurn(hub, thread, ids);
    expect(standing(hub, bot)).toEqual([]);
    expect(guard).toThrow("admins");
  }
  const foreign = workstreams(hub).intake({ projectRef: otherBot, text: "Elsewhere", channel: "app", clientRequestId: "other", by: "human" }).workstreamId;
  const wakes = new LeadWakes(hub);
  leadWiring(hub).ports.send = async (target, _message, id) => {
    nodeTurn(hub, target, [sendRunId(target, id)]);
    return false;
  };
  clock.ms++;
  await wakes["flushInner"](bot, [{ kind: "line", line: "factory", text: `News about ${foreign} and ${order}` }]);
  expect(turnOrders(hub, bot, clock.ms)).toEqual([]);
  expect(standing(hub, bot)).toEqual([]);
  expect(guard).toThrow("admins");
  clock.ms++;
  const result = { kind: "line", line: "task_result", workstreamId: order, text: `Compared with ${other}` } as const;
  await wakes["flushInner"](bot, [result]);
  expect(turnOrders(hub, bot, clock.ms)).toEqual([order]);
  expect(standing(hub, bot)).toEqual(first);
  clock.ms++;
  await wakes["flushInner"](bot, [result, { kind: "intent", workstreamId: other, text: "Other report" }]);
  expect(standing(hub, bot)).toEqual([]);
  clock.ms++;
  await wakes["flushInner"](bot, [{ ...result, workstreamId: foreign }]);
  expect(standing(hub, bot)).toEqual([]);
  expect(turnOrders(hub, bot, clock.ms)).toEqual([order]);
});

test("relayed and agent inputs never confer personal approval; same-person follow-ups still work", async () => {
  const { hub, say, open, guard, runs } = setup();
  const first = await say(admin);
  const second = await say(admin, "Follow up");
  nodeTurn(hub, thread, [first, second]);
  expect(guard).not.toThrow();
  expect(readWorkstream(hub.db.conn, open(first))?.startedBy).toEqual(admin);
  const relayed = await say(admin, "Relayed", "shortcuts");
  nodeTurn(hub, thread, [relayed]);
  expect(guard).toThrow("admins");
  expect(personMessages(hub, bot)).toEqual([[], undefined]);
  // A relay is still its sender's own message: an order the lead names it for is theirs to pay for.
  expect(readWorkstream(hub.db.conn, open(relayed))?.startedBy).toEqual(admin);
  await send(hub, caller("operate"), { projectRef: bot, text: "Agent update", clientRequestId: "update" });
  const agent = runs.at(-1)!;
  nodeTurn(hub, thread, [agent]);
  expect(guard).toThrow("admins");
  expect(readWorkstream(hub.db.conn, open())?.startedBy).toBeUndefined();
  nodeTurn(hub, thread, [first, agent]);
  expect(guard).toThrow("admins");
  // An admin's ask batched with an agent's message is still theirs to pay for, though it confers no approval.
  expect(readWorkstream(hub.db.conn, open())?.startedBy).toEqual(admin);
  store(hub).machineProjectForget(bot);
  expect(hub.db.all("SELECT 1 FROM lead_run_inputs")).toHaveLength(0);
});


test("a replacement link must replay its inputs before the lead can use them", async () => {
  const { hub, say, guard, clock } = setup();
  const a = await say(admin);
  const b = await say(member);
  const ex = executors(hub);
  const machine = thread.machineId;
  const connect = (linkId: number) => ex.attach(machine, {
    linkId,
    send: (frame) => queueMicrotask(() => ex.handleFrame(machine, { t: "session_reply", id: frame.id, result: { ok: { kind: "done" } } })),
  });
  const now = new Date(clock.ms).toISOString();
  const session: SessionSummary = {
    sessionId: thread.threadId, projectId: bot.projectId, title: "Lead", status: "running", model: "test", effort: "low",
    runtimeMode: "full-access", createdAt: now, updatedAt: now, activeRunId: a, activeRunStatus: "running",
    latestRun: { id: b, status: "queued", ordinal: 2 }, turnRunIds: [a], turnInputsComplete: true,
  };
  connect(1);
  await ex.awaitLive(machine);
  await ex.handleMachineEvent(machine, 1, { type: "session_updated", ...session }, false);
  await ex.handleMachineEvent(machine, 2, { type: "caught_up" }, false);
  expect(guard).not.toThrow();
  ex.detach(machine);
  connect(2);
  expect(guard).toThrow("admins");
  await ex.awaitLive(machine);
  expect(guard).toThrow("admins");
  await ex.handleMachineEvent(machine, 3, { type: "session_updated", ...session, turnRunIds: [a, b], latestRun: { id: b, status: "running", ordinal: 2 } }, false);
  await ex.handleMachineEvent(machine, 4, { type: "caught_up" }, false);
  expect(guard).toThrow("admins");
  ex.detach(machine);
});

test("a train notification still reaches its local order's starter without granting their role", async () => {
  const { hub, say, guard, clock, open } = setup();
  const asked = await say(admin);
  nodeTurn(hub, thread, [asked]);
  const order = open(asked);
  const wakes = new LeadWakes(hub);
  leadWiring(hub).ports.send = async (target, _message, id) => {
    nodeTurn(hub, target, [sendRunId(target, id)]);
    return false;
  };
  clock.ms++;
  await wakes["flushInner"](bot, [{ kind: "line", line: "train", text: `Report (${order}): merged` }]);
  expect(aboutFor(hub, bot, clock.ms)).toEqual({ workstreamId: order, for: admin });
  expect(guard).toThrow("admins");
  expect(standing(hub, bot)).toEqual([]);
});

test("confirmation of an edited automation is not permission for its previous run", async () => {
  const { hub, clock, runs } = setup();
  startAutomations(hub);
  const a = automations(hub);
  const [report] = a.create({ projectRef: bot, name: "Report", prompt: "First report", by: "human", webhook: false, confirmed: false });
  await a.run(report.automationId, { kind: "schedule", dueMs: clock.ms });
  nodeTurn(hub, thread, [runs[0]!]);
  expect(standing(hub, bot)).toEqual([]);
  a.update(report.automationId, { prompt: "Second report", confirmed: true }, "human");
  expect(standing(hub, bot)).toEqual([]);
});

test("a provider turn retains every delivered steer even when only the last run is active", async () => {
  const { hub, say, guard, open } = setup();
  const a = await say(admin, "First report");
  const b = await say(member, "Another report");
  const c = await say(admin, "Update the report");
  const d = await say(admin, "Send the summary");
  const replaced = (id: string, supersededBy: string, ordinal: number): RunInfo => ({
    id, supersededBy, ordinal, status: "interrupted", end: "superseded", startedAt: "2026-12-01T10:00:00Z",
  });
  const model = "openai/gpt-6.3-astra";
  // Each earlier input got a Superseded end before the next RunStarted, in the same provider turn.
  const mixed = [replaced(a, b, 1), replaced(b, c, 2), replaced(c, d, 3)];
  nodeRuns(hub, thread, model, [...mixed, { id: d, ordinal: 4, status: "running" }]);
  expect(guard).toThrow("admins");
  expect(() => open()).toThrow("say whose ask");
  expect(personMessages(hub, bot)).toEqual([[], undefined]);
  // Only an explicit link counts; a later queued input does not, even while the lead waits for approval.
  nodeRuns(hub, thread, model, [replaced(a, c, 1), { id: c, ordinal: 2, status: "waiting" }, { id: b, ordinal: 3, status: "queued" }]);
  expect(guard).not.toThrow();
  expect(personMessages(hub, bot)[0]).toEqual(["First report", "Update the report"]);
  // A stopped step starts a new provider turn, unlike a boundary steer. Other runners keep their own semantics.
  nodeRuns(hub, thread, model, [{ ...replaced(b, c, 1), supersededByStop: true }, { id: c, ordinal: 2, status: "running" }]);
  expect(guard).not.toThrow();
  nodeRuns(hub, thread, "claude", [replaced(b, c, 1), { id: c, ordinal: 2, status: "running" }]);
  expect(guard).not.toThrow();
  // An unrelated fresh turn after the batch does not inherit any of its inputs.
  nodeRuns(hub, thread, model, [...mixed, { id: d, ordinal: 4, status: "completed" }, { id: await say(admin), ordinal: 5, status: "running" }]);
  expect(guard).not.toThrow();
  expect(personMessages(hub, bot)[0]).toEqual(["Check the report"]);
});

for (const model of ["gpt-6.3-astra", "gemini-4-neon"]) {
  test(`${model}: incomplete linked summaries cannot certify the last input alone`, async () => {
    const { hub, say, guard, open } = setup();
    const a = await say(admin);
    const b = await say(member);
    for (const [first, last] of [[a, b], [b, a]] as const) {
      const runs: RunInfo[] = [
        { id: first, status: "interrupted", ordinal: 1, end: "superseded", supersededBy: last, startedAt: "2026-12-01T10:00:00Z" },
        { id: last, status: "running", ordinal: 2 },
      ];
      nodeRuns(hub, thread, model, runs, true);
      expect(guard).toThrow("admins");
      expect(() => open()).toThrow("can't be read whole");
      nodeRuns(hub, thread, model, runs);
      expect(guard).toThrow("admins");
      expect(() => open()).toThrow("say whose ask");
    }
  });
}

test("legacy follow distinguishes a clean next turn from a continued steer or untracked recovery", async () => {
  const { hub, say, guard, open } = setup();
  const a = await say(admin);
  const b = await say(member);
  const ex = executors(hub);
  ex.isConnected = () => true;
  ex.call = async () => ({ kind: "done" });
  const watching = ex.views.follow(thread);
  const now = new Date(hub.clock.now()).toISOString();
  const model = "gpt-6.3-astra";
  const current: RunInfo = { id: a, ordinal: 2, status: "running", startedAt: now };
  const observe = (previous: RunInfo) => {
    const runs = [previous, current];
    nodeRuns(hub, thread, model, runs, true);
    ex.views.applyFrame(thread.machineId, { sessionId: thread.threadId, at: now, event: {
      type: "snapshot", messages: [], items: [], runs, truncated: false,
      summary: { sessionId: thread.threadId, projectId: bot.projectId, title: "Lead", status: "running", model,
        effort: "low", runtimeMode: "full-access", createdAt: now, updatedAt: now, activeRunId: a, latestRun: current },
    } });
  };
  observe({ id: b, ordinal: 1, status: "completed", startedAt: now });
  await watching;
  expect(guard).not.toThrow();
  observe({ id: b, ordinal: 1, status: "interrupted", end: "superseded", supersededBy: a, startedAt: now });
  expect(guard).toThrow("admins");
  expect(() => open()).toThrow("say whose ask");
  observe({ id: b, ordinal: 1, status: "interrupted", end: "node_restarted" });
  expect(guard).toThrow("admins");
  expect(() => open()).toThrow("can't be read whole");
});

test("legacy follow withholds a surviving retry that a later preserved message may have joined", async () => {
  const { hub, say, guard, open } = setup();
  const a = await say(admin);
  const b = await say(member);
  const init = await say(admin);
  const ex = executors(hub);
  ex.isConnected = () => true;
  ex.call = async () => ({ kind: "done" });
  const watching = ex.views.follow(thread);
  const now = new Date(hub.clock.now()).toISOString();
  const model = "claude-opus-5-5";
  const lost = { end: "exited", failure: { class: "process_exited", message: "exited" } } as const;
  const observe = (retry: string, later: RunInfo) => {
    // The retry kept its ordinal through the host loss; the later message was preserved for the next dispatch.
    const runs: RunInfo[] = [
      { id: init, ordinal: 1, status: "completed", startedAt: now },
      { id: retry, ordinal: 2, status: "waiting", startedAt: now },
      { id: crypto.randomUUID(), ordinal: 3, status: "failed", startedAt: now, ...lost },
      later,
      { id: crypto.randomUUID(), ordinal: 5, status: "queued" },
    ];
    nodeRuns(hub, thread, model, runs, true);
    ex.views.applyFrame(thread.machineId, { sessionId: thread.threadId, at: now, event: {
      type: "snapshot", messages: [], items: [], runs, truncated: false,
      summary: { sessionId: thread.threadId, projectId: bot.projectId, title: "Lead", status: "running", model,
        effort: "low", runtimeMode: "full-access", createdAt: now, updatedAt: now, activeRunId: retry, latestRun: runs[4] },
    } });
  };
  for (const [retry, later] of [[a, b], [b, a]] as const) {
    observe(retry, { id: later, ordinal: 4, status: "failed", ...lost });
    if (retry === a) await watching;
    expect(guard).toThrow("admins");
    expect(() => open()).toThrow("can't be read whole");
  }
  // Still queued, the later message is not part of the retry's turn.
  observe(a, { id: b, ordinal: 4, status: "queued" });
  expect(guard).not.toThrow();
});

test("recovered messages keep their own requester or make a combined turn ambiguous", async () => {
  const { hub, say, guard, open } = setup();
  const a = await say(admin, "First report");
  const b = await say(member, "Second report");
  const c = await say(admin, "Continue");
  for (const [first, next] of [[a, b], [b, a]] as const) {
    nodeRuns(hub, thread, "claude", [
      { id: first, ordinal: 1, status: "interrupted", end: "node_restarted" },
      { id: next, ordinal: 2, status: "running", carriedRunIds: [first] },
    ]);
    expect(guard).toThrow("admins");
    expect(() => open()).toThrow("say whose ask");
  }
  nodeRuns(hub, thread, "claude", [{ id: c, ordinal: 1, status: "running", carriedRunIds: null }]);
  expect(guard).toThrow("admins");
  nodeRuns(hub, thread, "claude", [{ id: c, ordinal: 1, status: "running", carriedRunIds: [a] }]);
  expect(guard).not.toThrow();
  expect(personMessages(hub, bot)[0]).toEqual(["First report", "Continue"]);
});
