// `fleetd github-token renew` (cli/github_token.ts): what an agent's git or gh runs on a placeholder token. It asks the
// node for the session's order's token now, and answers by its exit code alone, saying why on stderr when none came.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { run } from "../../src/cli/github_token.ts";

const saved = { sock: process.env.FLEETD_NODE_SOCK, thread: process.env.FLEETD_THREAD_ID };
let err: string[] = [];
beforeEach(() => {
  err = [];
  spyOn(process.stderr, "write").mockImplementation(((s: string) => (err.push(s), true)) as never);
  process.env.FLEETD_NODE_SOCK = "/run/node.sock";
  process.env.FLEETD_THREAD_ID = "th-1";
});
afterEach(() => {
  (process.stderr.write as unknown as { mockRestore(): void }).mockRestore();
  for (const [k, v] of [["FLEETD_NODE_SOCK", saved.sock], ["FLEETD_THREAD_ID", saved.thread]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test("asks the node for its session's order's token, and ends 0 once the workspace renewed it", async () => {
  const sent: unknown[] = [];
  const code = await run(["renew"], async (sock, frame) => {
    sent.push({ sock, frame });
    return { result: { renewed: "yes" } };
  });
  expect(code).toBe(0);
  expect(err).toEqual([]);
  expect(sent).toMatchObject([{ sock: "/run/node.sock", frame: { t: "browser_call", call: { op: "github_token_renew" }, threadId: "th-1" } }]);
});

test("says why when none came: the workspace's answer, a refusal, or no node", async () => {
  expect(await run(["renew"], async () => ({ result: { renewed: "no", problem: "it was asked for moments ago" } }))).toBe(1);
  expect(await run(["renew"], async () => ({ error: { code: "forbidden", message: "not a task" } }))).toBe(1);
  expect(await run(["renew"], async () => Promise.reject(new Error("ECONNREFUSED")))).toBe(1);
  expect(err).toEqual([
    "fleetd: the workspace didn't renew the order's GitHub token: it was asked for moments ago\n",
    "fleetd: the workspace didn't renew the order's GitHub token: not a task\n",
    "fleetd: couldn't ask the workspace for a GitHub token: Error: ECONNREFUSED\n",
  ]);
  delete process.env.FLEETD_NODE_SOCK;
  expect(await run(["renew"], async () => ({ result: { renewed: "yes" } }))).toBe(2);
});
