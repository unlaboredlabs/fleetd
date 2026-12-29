import type { Service } from "../../area.ts";
import { prompts } from "../../leads/prompts.ts";
import { send } from "../queue/index.ts";
import type { SendContinue } from "./port.ts";

export const queued =
  (service: Service): SendContinue =>
  async (tx, _team, thread, clientMessageId, taskId) => {
    if (taskId) return "task";
    const message = (await prompts(tx).forThread(thread.machineId, thread.threadId)).render("usage.continue", {});
    await send({ tx, clock: service.clock }, thread, message, clientMessageId);
  };
