// A lead is woken, and its next turn sees why: a writer asks its lead with ask_lead (fleetd's own agent tool, called
// from the writer's session as claude would), the hub wakes the project's running lead with the question, and the
// lead's next turn is given it. The lead answers with message_agent, and the writer's next turn is given the answer.
// Both wakes go through the hub's write queue to the node, so a send that never reaches the node (the Bun executor's
// missing sendWith, #1278) fails here, where nothing else in the lab woke a lead.
import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { check, ok, sleep } from "../harness.ts";
import type { Factory } from "./kit.ts";

const ENDS = ["thread.completed", "thread.failed", "thread.interrupted"];

export async function leadWake(f: Factory) {
  // The lead runs, and its first turn is over: what comes next is a wake.
  const from = await f.cursor();
  const started = await f.callTool("lead_start", f.ref);
  check(!started.isError, `lead_start: ${JSON.stringify(started.body)}`);
  const lead = started.body.threadId as string;
  await f.waitEvent("the lead's first turn ends", 120_000, { cursor: from, types: ENDS, match: (e) => e.threadId === lead });
  const leadTurns = f.messages(lead).length;

  // The writer asks from its own session: agent-mcp names it by the session its shell runs in.
  const question = "Which shelf holds the pears? (lab-question)";
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask_lead", arguments: { question } } };
  const w = f.workstream("Shelf check.");
  const spawned = f.spawnWriter(w, "shelf check", `Check the shelves; ask your lead where the pears go.\nlab-run: printf '%s\\n' '${JSON.stringify(call)}' | fleetd agent-mcp --role worker`);
  const taskId = spawned.taskId as string;
  const asked = await f.waitTask(taskId, ["idle", "done"]);
  const writer = asked.threadRef.threadId as string;
  check(f.messages(writer).length === 1, `${taskId} ran one turn, its brief: ${JSON.stringify(f.messages(writer))}`);

  // The lead's next turn is given the question.
  const woke = await f.until(`the lead is woken with ${taskId}'s question`, 60_000, async () => {
    const turn = f.messages(lead).slice(leadTurns).find((m) => m.includes(question));
    return turn ?? (await sleep(250), undefined);
  });
  check(woke.includes(taskId), `the lead's wake names ${taskId}:\n${woke}`);
  ok(`${taskId}'s ask_lead woke the lead; its next turn began: "${woke.split("\n")[0]!.slice(0, 90)}…"`);

  // The lead answers, and the writer's next turn is given the answer.
  const answer = "Top shelf, left of the apples. (lab-answer)";
  const sent = f.lead("message_agent", { taskId, message: answer });
  check(sent.code === 0, `message_agent ${taskId}: ${sent.text}`);
  const heard = await f.until(`${taskId} is given the lead's answer`, 60_000, async () => {
    const turn = f.messages(writer).slice(1).find((m) => m.includes(answer));
    return turn ?? (await sleep(250), undefined);
  });
  ok(`the lead's message_agent answered ${taskId}; its next turn began: "${heard.split("\n")[0]!.slice(0, 90)}…"`);
}

/** The lab's claude always returns a canned answer. Check the prompt it actually received, not its reply. */
export async function instructions(f: Factory) {
  // With the person's text first, an API path must not be mistaken for a runner command.
  const template = await f.person("prompt_set", { id: "chat.human", scope: "project", projectRef: f.ref, text: "{{text}}{{files}}\nSent by {{writer}} ({{when}}, {{id}})." });
  check(!template.isError, `chat.human: ${JSON.stringify(template.body)}`);
  const cursor = await f.cursor();
  const started = await f.person("lead_start", f.ref);
  check(!started.isError, `lead_start: ${JSON.stringify(started.body)}`);
  const lead = started.body.threadId as string;
  const completed = (from: number) => f.waitEvent("the same inventory lead answers", 60_000, { cursor: from, types: ["thread.completed"], match: (e) => e.threadId === lead });
  await completed(cursor);

  // Keep the worker's original thread open as well. A lead message resumes the same agent.
  const taskId = f.spawnWriter(f.workstream("Stock count"), "Count crates", "lab-monitor: Stock tally\n").taskId as string;
  const worker = (await f.waitTask(taskId, ["done"])).threadRef.threadId as string;
  check(f.messages(worker).length === 1, "the worker started before any instructions were saved");
  const save = async (scope: "global" | "project", text: string) => {
    const saved = await f.person("prompt_set", { id: "instructions", scope, ...(scope === "project" ? { projectRef: f.ref } : {}), text });
    check(!saved.isError, `prompt_set: ${JSON.stringify(saved.body)}`);
  };
  const rule = `Count crates first: ${randomUUID()}.`;
  const global = `Use metric units: ${randomUUID()}.`;
  const both = async (expected: string | undefined, question = `Stock count ${randomUUID()}`) => {
    const before = f.messages(lead).length;
    const from = await f.cursor();
    const sent = await f.person("chat_send", { projectRef: f.ref, text: question, clientRequestId: randomUUID() });
    check(!sent.isError, `chat_send: ${JSON.stringify(sent.body)}`);
    await completed(from);
    const n = f.messages(worker).length;
    const since = await f.cursor();
    const answer = f.lead("message_agent", { taskId, message: question });
    check(answer.code === 0, `message_agent: ${answer.text}`);
    await f.waitEvent("the same worker answers", 60_000, { cursor: since, types: ["thread.completed"], match: (e) => e.threadId === worker });
    for (const [who, turn] of [["lead", f.messages(lead)[before]], ["worker", f.messages(worker)[n]]] as const) {
      check(turn?.includes(question), `${who} got the question on its next turn: ${turn}`);
      if (expected) check(turn!.split(expected).length === 2, `${who} got the new instructions exactly once: ${turn}`);
      else check(!turn!.includes("Custom instructions from the human"), `${who} got no repeat on an unchanged turn: ${turn}`);
      for (const old of [rule, global]) if (!expected?.includes(old)) check(!turn!.includes(old), `${who} repeated a removed or unchanged rule: ${turn}`);
    }
  };
  await save("project", rule);
  await both(rule, "/api/stock returns 500. Why?");
  await save("global", global);
  await both(`${global}\n\n${rule}`);
  await both(undefined);
  await save("project", "");
  await both(global);
  await save("global", "");
  await both("No custom instructions remain.");
  await both(undefined);
  ok("inventory's running lead and worker received both scopes and clears without repeats");

  // Let a host Monitor (not a hub send) wake the sleeping session after the save. The pipe makes the
  // order deterministic: the command cannot print until we release it after the first turn ended.
  const pipe = join(f.project.root, "ready");
  execFileSync("mkfifo", [pipe]);
  const fd = openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK);
  try {
    const args = { command: "read -r line < ready && echo $line", timeout_ms: 30_000 };
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "monitor", arguments: args } };
    const text = `Wait for the count.\nlab-run: printf '%s\\n' '${JSON.stringify(call)}' | fleetd agent-mcp --role worker`;
    const arm = await f.cursor();
    const armed = await f.person("chat_send", { projectRef: f.ref, text, clientRequestId: randomUUID() });
    check(!armed.isError, `chat_send: ${JSON.stringify(armed.body)}`);
    await completed(arm);
    const update = `Count crates first: ${randomUUID()}.`;
    await save("project", update);
    const wake = await f.cursor();
    writeSync(fd, "count-ready\n");
    await completed(wake);
    const last = f.messages(lead).at(-1)!;
    check(last.includes("count-ready") && last.includes(update), `the Monitor wake needs the new instructions: ${last}`);
    ok("the host Monitor's own turn carried the instructions saved while it waited");
  } finally {
    closeSync(fd);
  }
}
