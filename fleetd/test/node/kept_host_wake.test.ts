// A session kept to a few tools is still woken by its own host: a real session host, the node's real socket and the
// kernel's word for who wrote each frame. Only the agent and the hub are stand-ins. The host's wake (a command it
// watched for the session printed a line) reaches the workspace as the session's; the same frame written by the
// agent's own process, which the list gives no `monitor`, is refused.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LeadRelay, leadSocketPath, serveLeadSocket } from "../../src/node/lead/index.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

const home = tempHome();
afterAll(home.done);
setDefaultTimeout(60_000);

test("a helper kept to Read, Grep, Glob and Bash is woken by its host when a command it left running prints; its own process can't send that wake", async () => {
  const repo = join(home.dir, "repo");
  gitRepo(repo);
  const answer = join(home.dir, "answer.json");
  const bin = join(home.dir, "fake-claude");
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(bin + ".ts")} "$@"\n`, { mode: 0o755 });
  // The agent: on "watch" it hands its host a command to watch, as a command left in the background is; on "wake" it
  // writes the host's wake to the node's socket itself.
  writeFileSync(bin + ".ts", `
import { writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("2.1.332 (Claude Code)"); process.exit(); }
const out = value => console.log(JSON.stringify(value));
const ask = (path, frame) => new Promise(resolve => {
  let got = "";
  const socket = createConnection(path, () => socket.write(JSON.stringify(frame) + "\\n"));
  socket.on("data", chunk => { got += chunk; if (got.includes("\\n")) { socket.end(); resolve(got.trim()); } });
});
out({ type: "system", subtype: "init", claude_code_version: "2.1.332", model: "claude-sonnet", cwd: process.cwd() });
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
  if (msg.type !== "user") continue;
  if (msg.message.content === "watch") await ask(process.env.FLEETD_MONITOR_SOCK, { command: "echo ready", description: "build" });
  if (msg.message.content === "wake")
    writeFileSync(${JSON.stringify(answer)}, await ask(process.env.FLEETD_NODE_SOCK, { t: "lead_call", id: "a1", cwd: process.cwd(), call: { op: "monitor_wake", wake: "11111111-1", text: "from the agent" } }));
  if (msg.uuid) out({ type: "command_lifecycle", command_uuid: msg.uuid, state: "started" });
  out({ type: "result", subtype: "success", is_error: false, result: "Done" });
}
`);
  const config = sessionConfig(home.dir, { claudeBin: bin, fleetd: [process.execPath, join(import.meta.dir, "../../src/main.ts")] });
  const service = await SessionService.start(config);
  const hub: { op: unknown; session?: string; text?: unknown }[] = [];
  const relay = new LeadRelay();
  relay.call = async (frame) => {
    const call = frame.call as { op: string; wake?: string; text?: string };
    hub.push({ op: call.op, session: frame.threadId, text: call.text });
    return { id: frame.id, result: { op: call.op, runId: `${frame.threadId}-monitor-${call.wake}` } };
  };
  const stopSocket = await serveLeadSocket(leadSocketPath(config.home), {
    relay, identify: (pid) => service.peerSession(pid), maskFor: (session) => service.maskFor(session), only: (session) => service.only(session),
  });
  const { ok } = hubCalls(() => service);
  const done = (id: string) => until(id, () => service.store.run("helper", id)?.status === "completed");
  try {
    service.attach(() => {});
    await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
    // A writer's helper, as the hub launches it.
    await ok("launch", {
      sessionId: "helper", projectId: "p1", runtimeMode: "full-access", role: "worker", workspace: { type: "root" }, runId: "start", prompt: "Start",
      allowedTools: ["Read", "Grep", "Glob", "Bash"], allowedOnly: true,
    });
    await done("start");
    expect(service.only("helper")).toEqual(["Read", "Grep", "Glob", "Bash"]);

    await ok("send", { sessionId: "helper", runId: "r1", text: "watch" });
    const wake = await until("the host's wake at the workspace", () => hub.find((c) => c.op === "monitor_wake"));
    expect(wake).toMatchObject({ session: "helper", text: expect.stringContaining("ready") });

    await ok("send", { sessionId: "helper", runId: "r2", text: "wake" });
    await until("the node's answer to the agent", () => existsSync(answer));
    expect(JSON.parse(readFileSync(answer, "utf8"))).toMatchObject({
      t: "lead_result", error: { code: "forbidden", message: expect.stringContaining("monitor is not one of the tools this session may use") },
    });
    expect(hub.filter((c) => c.text === "from the agent")).toEqual([]);
  } finally {
    await service.stopAll();
    stopSocket();
  }
});
