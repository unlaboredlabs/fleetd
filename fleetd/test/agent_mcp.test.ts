// `fleetd agent-mcp`: the tools each role lists, the calls each makes, and how it answers.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { callOf, handle, type LeadDeps } from "../src/cli/agent_mcp/index.ts";
import { toolList } from "../src/cli/agent_mcp/tools.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
beforeAll(() => {
  home = tempHome();
});
afterAll(() => home.done());

const names = (role: "lead" | "worker") => toolList(role).tools.map((t) => t.name);
const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (why) {
    return String(why);
  }
  throw new Error("expected a refusal");
};

describe("agent-mcp", () => {

  test("a worker sees only report, ask_lead, its brief, agents, CI, helpers, decisions, reviews, images, artifacts, share links, attachments and browser", () => {
    expect(names("worker")).toEqual([
      "agents", "decisions_search", "report", "ask_lead", "brief_read", "agent_message", "wait_ci", "start_helper", "monitor", "review_read", "chat_file", "publish_artifact",
      "share_port", "artifact_read", "attachment_read", "session_start", "browser_check", "desktop", "session_end", "request_takeover", "fill_credential", "fill_address",
      "vault_items", "vault_store", "request_sign_in",
    ]);
    const lead = names("lead");
    for (const tool of [
      "spawn_agent", "message_agent", "agents", "stop_agent", "request_secret", "decide", "brief", "close", "gated_run", "gated_task_run",
      "remember", "forget", "memory_read", "nudge", "checklist", "skill_install", "skill_save", "project_message",
      "factory_status", "chat_search", "chat_read", "confirm_step", "review_read", "chat_file", "publish_artifact",
      "artifact_read", "attachment_read",
    ]) {
      expect(lead).toContain(tool);
    }
    // The old names are gone from the list and no longer answered: an older lead or skill that names them is told so.
    for (const gone of ["automation_pause", "chat_image"]) {
      expect(lead).not.toContain(gone);
      expect(refusal(() => callOf("lead", gone, {}))).toBe(`No tool ${gone} here.`);
    }
    expect(lead).not.toContain("report");
    expect(lead).not.toContain("ask_lead");
    // A worker calling a lead's tool by name gets nothing sent.
    expect(refusal(() => callOf("worker", "spawn_agent", {}))).toBe("No tool spawn_agent here.");
  });

  test("spawn_agent offers only hosted placement and leaves it unset by default", () => {
    const input = { workstreamId: "W1", title: "Check the browser", prompt: "Run the benchmark" };
    expect(callOf("lead", "spawn_agent", input)).not.toHaveProperty("placement");
    expect(callOf("lead", "spawn_agent", { ...input, placement: "hosted" }).placement).toBe("hosted");
    expect(refusal(() => callOf("lead", "spawn_agent", { ...input, placement: "devbox" }))).toContain("expected `hosted`");
  });

  test("spawn_agent accepts just the three computer sizes without forcing placement", () => {
    const input = { workstreamId: "W1", title: "Check the browser", prompt: "Run the benchmark" };
    expect(callOf("lead", "spawn_agent", input)).not.toHaveProperty("size");
    for (const size of ["2/4", "4/8", "8/16"]) {
      const call = callOf("lead", "spawn_agent", { ...input, size });
      expect(call.size).toBe(size);
      expect(call).not.toHaveProperty("placement");
    }
    expect(refusal(() => callOf("lead", "spawn_agent", { ...input, size: "16/32" }))).toContain("8/16");
  });

  test("spawn_agent requests a fresh computer only on explicit true", () => {
    const input = { workstreamId: "W1", title: "Clean trial", prompt: "Run the trial" };
    expect(callOf("lead", "spawn_agent", input)).not.toHaveProperty("fresh");
    for (const fresh of [false, true]) expect(callOf("lead", "spawn_agent", { ...input, fresh }).fresh).toBe(fresh);
    expect(refusal(() => callOf("lead", "spawn_agent", { ...input, fresh: "true" }))).toContain("boolean");
  });

  test("a linked command is a separate, closed, lead-only operation", () => {
    const input = { argv: ["echo", "example"], class: "irreversible", reason: "Test", taskId: "T4", workstreamId: "W1" };
    expect(callOf("lead", "gated_task_run", input)).toEqual({ op: "gated_task_run", ...input });
    expect(refusal(() => callOf("worker", "gated_task_run", input))).toContain("No tool");
    expect(refusal(() => callOf("lead", "gated_task_run", { ...input, cwd: "/work" }))).toContain("unknown field");
  });

  test("calls go through the node socket with the session named", async () => {
    const sent: Record<string, unknown>[] = [];
    const deps: LeadDeps = {
      pwd: undefined, sock: "/n.sock", thread: "s1", cwd: "/work/p",
      send: async (socket, frame) => {
        sent.push({ socket, ...frame });
        return {
          t: "lead_result", id: "x",
          error: { code: "forbidden", message: "T3 is a task, and a task's agent can't start agents.", fix: "Do this work yourself." },
        };
      },
    };
    const message = {
      jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_lead", arguments: { question: "Which DB?" } },
    };
    const answer = (await handle("worker", message, deps)) as any;
    expect(sent).toEqual([{
      socket: "/n.sock", t: "lead_call", id: expect.stringMatching(new RegExp(`^cli-${process.pid}-[0-9a-f-]{36}$`)), cwd: "/work/p", threadId: "s1",
      call: { op: "ask_lead", question: "Which DB?" },
    }]);
    expect(answer.id).toBe(7);
    expect(answer.result.isError).toBe(true);
    expect(answer.result.content[0].text).toBe(
      "Refused: T3 is a task, and a task's agent can't start agents.\nNext: Do this work yourself.",
    );
    expect(await handle("worker", { jsonrpc: "2.0", method: "notifications/initialized" }, deps)).toBeUndefined();
    // A browser tool goes as a browser call, which the node answers itself.
    await handle("worker", { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "session_end" } }, deps);
    expect(sent[1]!.t).toBe("browser_call");
  });
});
