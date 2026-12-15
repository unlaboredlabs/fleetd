import { expect, test } from "bun:test";
import { leadCalls, type LeadResultFrame } from "../src/hub/lead_calls/index.ts";
import { registerLeadCalls } from "../src/hub/projects/calls.ts";
import { addingGh } from "../src/hub/projects/discover.ts";
import { checkCreate, createRequest } from "../src/hub/projects/repo_create_rules.ts";
import { TrainGitHub } from "../src/hub/train/github.ts";
import { node, settle } from "./project-kit.ts";
import { AT, kit } from "./work-kit.ts";

async function rig() {
  const k = kit();
  const n = await node(k, ["repos", "project_env_copy"]);
  n.event({ type: "project_upserted", projectId: "notes", title: "Notes", workspaceRoot: "/home/me/notes", updatedAt: AT });
  await settle();
  const ran: string[][] = [];
  const runner = {
    run: async (args: string[]) => {
      ran.push(args);
      return { exitCode: 0, stdout: 'HTTP/2.0 200 X\r\n\r\n{"login":"ada"}', stderr: "" };
    },
  };
  const noFresh = { expect() {}, forget() {}, touch() {}, fail() {} };
  Object.assign(addingGh(k.hub), { github: () => new TrainGitHub(runner, noFresh, Date.now, async () => {}) });
  k.hub.db.conn.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES ('devbox', 'notes', 'th-lead', '', 1)");
  k.hub.db.conn.run(
    `INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) VALUES (4, 'devbox', 'notes', 'W1', 'running', 'th-task', '{"taskId":"T4","projectRef":{"machineId":"devbox","projectId":"notes"}}')`,
  );
  registerLeadCalls(k.hub);
  const send = (threadId: string, call: Record<string, unknown>) =>
    leadCalls(k.hub).answer("devbox", { id: "c1", cwd: "/home/me/notes", call: call as never, threadId });
  const posts = () => ran.filter((a) => a[3] === "POST");
  return { send, posts };
}

const refusal = (frame: LeadResultFrame) => ("error" in frame ? frame.error : undefined);

test("only a lead makes a repo, and only with a name and private said", async () => {
  const k = await rig();
  expect(refusal(await k.send("th-task", { op: "repo_create", name: "email-client", private: true }))?.code).toBe("forbidden");
  expect(refusal(await k.send("th-lead", { op: "repo_create", name: "email-client" }))?.code).toBe("invalid");
  expect(refusal(await k.send("th-lead", { op: "repo_create", name: "a b", private: true }))?.code).toBe("invalid");
  expect(k.posts()).toEqual([]);
  // The shared rules: the account's own repos at user/repos, an organisation's at its own, always with a README.
  const call = checkCreate({ name: "email-client", private: false });
  expect(createRequest(call, "ada")).toEqual({ path: "user/repos", body: { name: "email-client", private: false, auto_init: true } });
  expect(createRequest({ ...call, owner: "ADA" }, "ada").path).toBe("user/repos");
  expect(createRequest({ ...call, owner: "acme" }, "ada").path).toBe("orgs/acme/repos");
  expect(() => checkCreate({ name: "email-client", private: "yes" })).toThrow("Give private");
});
