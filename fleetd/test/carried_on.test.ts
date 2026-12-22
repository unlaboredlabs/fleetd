// The waits and words an ordinary session's failed turn is carried on with, which the private benchmark must match.
import { expect, test } from "bun:test";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { parseMs } from "../src/hub/store/time.ts";
import { classifyLimit, limitData, parkedOf } from "../src/hub/usage/classify.ts";
import { usage } from "../src/hub/usage/wire.ts";
import { LAST, limited, recovered, waited } from "./carried_on.ts";
import { tasksKit, until } from "./tasks-kit.ts";

const model = "gpt-6.3-astra";

test("an ordinary session that hits a 429 twice goes on in its thread after a minute, then two", async () => {
  const kit = tasksKit();
  const { clock, hub, ports, t: tasks } = kit;
  const meter = usage(hub);
  ports.parkedOf = parkedOf;
  const { taskId, threadRef } = await kit.spawn("Dark mode");
  const step = async (ms: number) => {
    clock.ms += ms;
    await meter["tick"]();
    await tasks.sweep();
    await tasks.startsRecorded();
  };
  let runId = "r1";
  for (const [index, minutes] of limited.minutes.entries()) {
    const limit = classifyLimit({ errorClass: limited.failure.class, at: new Date(clock.ms).toISOString(), model })!;
    kit.threadRow("s1", "failed", "", { model });
    kit.thread("thread.usage_limited", "s1", { runId, model, error: limited.failure, ...limitData(limit) });
    await meter.drain();
    await step(0);
    await step(minutes * 60_000 - 1000);
    expect(ports.sends).toHaveLength(index);
    await step(1000);
    expect(ports.sends).toHaveLength(index + 1);
    const { thread, message: text, id } = ports.sends[index]!;
    expect([thread, text]).toEqual([threadRef!, limited.text]);
    runId = sendRunId(thread, id);
    ports.runs.set("s1", runId);
    expect(tasks.get(taskId)?.state).toBe("running");
  }
  expect(ports.launches).toHaveLength(1);
  hub.shutdown.abort();
});

test.each(Object.entries(recovered))("an ordinary session's turn that ends on a %s goes on in its thread", async (_name, { failure, minutes, texts }) => {
  const kit = tasksKit();
  const { clock, hub, ports, t: tasks } = kit;
  ports.actionTexts = async () => [[LAST, undefined]] as never;
  void tasks.run();
  try {
    const { taskId, threadRef } = await kit.spawn("Dark mode");
    let runId = "r1";
    for (const [index, wait] of minutes.entries()) {
      const { keptTurn } = failure as { keptTurn?: boolean };
      ports.runs.set("s1", runId);
      const from = clock.ms;
      kit.thread("thread.failed", "s1", { runId, endCause: "failed", error: failure, model, ...(keptTurn ? { keptTurn } : {}) });
      if (wait) {
        await until(() => tasks.get(taskId)?.recovery?.nextAt !== undefined);
        const due = parseMs(tasks.get(taskId)!.recovery!.nextAt!)!;
        expect(waited(due - from, wait)).toBeTrue();
        clock.ms = due + 1;
        tasks.retrySoon();
      }
      await until(() => ports.sends.length > index && tasks.get(taskId)?.state === "running");
      const { thread, message, id } = ports.sends[index]!;
      expect([thread, message]).toEqual([threadRef!, texts[index]!]);
      runId = sendRunId(thread, id);
    }
    expect(ports.launches).toHaveLength(1);
  } finally {
    hub.shutdown.abort();
  }
});
