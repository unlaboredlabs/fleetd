// An instance as a process of its own, for a test to kill (./launch.test.ts): set up from the environment, on the clock
// the test stands on (NOW_MS), it starts each task named on a line of its stdin (`<team> <task>`). It has no timers, so
// it runs no job: nothing happens in it but what the test asks.
import { configFromEnv } from "../../src/config.ts";
import { starts } from "../../src/tasks/launch.ts";
import { instance, MASTER_KEY, type TestDb } from "../harness.ts";

const at = Number(process.env.NOW_MS);
const config = configFromEnv(process.env, { sealedAs: MASTER_KEY.sealedAs });
const one = await instance({ pooledUrl: config.databaseUrl, directUrl: config.directUrl } as TestDb, config.name, { clock: { now: () => at }, config });
console.log(`serving on port ${one.httpPort}`);
for await (const line of console) {
  const [team, task] = line.trim().split(" ");
  if (team && task) void starts(one.service).start(team, task).catch(() => {});
}
