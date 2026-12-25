// What a session's start says of its tool's flags and variables: one the tool no longer takes is kept for Settings and
// said once in the bot's chat, and a value a machine lost is brought to it again.
import type { ToolOptionsStart } from "../../shared/tool_options.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";
import { spread } from "../claude_accounts/spread.ts";
import { executors } from "../executor/index.ts";
import { executorHooks } from "../executor/hooks.ts";
import { leads } from "../leads/index.ts";
import { link } from "../link/index.ts";
import { TaskRecords } from "../tasks/records.ts";
import { bring, changed, toolOptions } from "./index.ts";
import { afterStart } from "./rules.ts";

export function noteStart(hub: Hub, thread: { machineId: string; threadId: string }, start: ToolOptionsStart): void {
  const s = toolOptions(hub);
  const row = s.get(start.tool);
  if (row === undefined) return;
  const { machineId, threadId } = thread;
  if (Date.parse(start.at) > Date.parse(row.updatedAt)) {
    const lost = start.missing.filter((n) => row.sealedOn[n]?.some((x) => x.machineId === machineId));
    for (const name of lost) s.putSealedOn(row.tool, name, row.sealedOn[name]!.filter((x) => x.machineId !== machineId));
    if (lost.length > 0) void spread(hub);
  }
  const after = afterStart(row, machineId, start);
  if (after === undefined) return;
  s.putStarts(row.tool, after.starts);
  if (after.news) changed(hub, row.tool, after.line ?? "What a coding tool takes of its flags and variables changed");
  if (after.line === undefined) return;
  const bot = TaskRecords.byThread(hub.db.conn, thread)?.task.projectRef ?? leads(hub).records.leadByThread(machineId, threadId)?.projectRef;
  if (bot !== undefined) chat(hub).activity(bot, { kind: "connection", tone: "warning", label: after.line });
}

export function start(hub: Hub): void {
  executorHooks(hub).onToolOptions((thread, said) => noteStart(hub, thread, said));
  link(hub).onLinked(({ machineId }) => {
    void executors(hub)
      .awaitLive(machineId, hub.shutdown.signal)
      .then(() => toolOptions(hub).inTurn(() => bring(hub, [machineId])))
      .then((problems) => problems.forEach((p) => console.warn(`tool options: ${p}`)))
      .catch(() => {});
  });
}
