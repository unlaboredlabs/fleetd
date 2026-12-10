// `fleetd node join --enroll-only` with a worker enroll code, against a hub on
// a scratch home: it enrolls and exits 0, and re-running with the spent code leaves node.json enrolled.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { Hub } from "../../src/hub/api/hub.ts";
import { serve, stop } from "../../src/hub/http/index.ts";
import { build } from "../../src/hub/serve/index.ts";
import { nodeCommand } from "../../src/cli/node.ts";
import { hubHome, tempHome } from "../helpers.ts";

let hub: Hub;
let server: ReturnType<typeof serve>;
let hubUrl = "";
let home: ReturnType<typeof hubHome>;

beforeAll(() => {
  home = hubHome();
  const built = build(home.dir, { host: "127.0.0.1", port: 0 });
  hub = built.hub;
  server = serve(hub, built.tools, 0);
  hubUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  if (server) await stop(server);
  hub?.shutdown.abort();
  hub?.db.close();
  home?.done();
});

async function runNodeJoin(argv: string[]): Promise<{ code: number; stderr: string }> {
  let stderr = "";
  const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write);
  try {
    const code = await nodeCommand(argv);
    return { code, stderr };
  } finally {
    spy.mockRestore();
  }
}

// Run again from the shell's history with its spent code, a join wrote enrolled: false before the workspace refused it,
// and left a working machine un-enrolled: `node run` then said it had never joined.
test("a join run again with a spent code keeps the machine joined", async () => {
  const { token: code } = hub.auth.nodes.createEnrollToken("builder-2", "test");
  const scratch = tempHome();
  try {
    const node = join(scratch.dir, "node-twice");
    const argv = ["join", "--workspace", hubUrl, "--token", code, "--machine", "builder-2", "--home", node, "--enroll-only"];
    expect((await runNodeJoin(argv)).code).toBe(0);
    const before = readFileSync(join(node, "node.json"), "utf8");
    const again = await runNodeJoin(argv);
    expect(again.code).not.toBe(0);
    expect(again.stderr).toContain("already used");
    expect(again.stderr).toContain(`nothing changed here: builder-2 is still joined to ${hubUrl}`);
    expect(readFileSync(join(node, "node.json"), "utf8")).toBe(before);
    expect(JSON.parse(before).enrolled).toBe(true);
  } finally {
    scratch.done();
  }
});

// `--mac` reaches the join (it was once dropped, so the agents' Mac joined as a plain runner): off a Mac it refuses
// before writing anything, with may_join's words. On the Mac it writes `agentsMac` and `mac.enabled`.
test.skipIf(process.platform === "darwin")("node join --mac off a Mac refuses and writes no config", async () => {
  const scratch = tempHome();
  try {
    const node = join(scratch.dir, "node");
    const joined = await runNodeJoin(["join", "--hub", "http://127.0.0.1:9", "--token", "fle_x", "--machine", "mac-1", "--mac", "--home", node]);
    expect(joined.code).toBe(1);
    expect(joined.stderr).toContain("--mac is for the agents' Mac");
    expect(existsSync(join(node, "node.json"))).toBe(false);
  } finally {
    scratch.done();
  }
});

test("node join --enroll-only exits non-zero promptly on SIGTERM while connecting to an unresponsive hub", async () => {
  const srv = createServer(() => {});
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const scratch = tempHome();
  try {
    const node = join(scratch.dir, "node-sigterm");
    const pending = runNodeJoin(["join", "--workspace", `http://127.0.0.1:${port}`, "--token", "fle_test", "--machine", "m1", "--home", node, "--enroll-only"]);
    // Wait for the TCP connection to the silent listener before signalling, so the connect/handshake is in flight.
    await new Promise<void>((resolve) => srv.once("connection", () => resolve()));
    process.emit("SIGTERM");
    const res = await pending;
    expect(res.code).toBe(1);
    expect(JSON.parse(readFileSync(join(node, "node.json"), "utf8")).enrolled).toBe(false);
  } finally {
    srv.close();
    scratch.done();
  }
});
