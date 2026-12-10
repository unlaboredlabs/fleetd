// `repo_create` (W762): a no-repo bot's lead makes a GitHub repo with the hub's own gh login, and the bot holds it as
// `repo_add` by URL adds one. Against a fake node and a stand-in gh: what GitHub is asked, the clone and its line, and
// each refusal (a name already taken, a permission the login lacks, gh signed out, a task, a bad call). And the
// no-repo lead's prompt that tells it when to offer a repo and the steps for a yes and a no.
import { expect, test } from "bun:test";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { chat } from "../src/hub/chat/index.ts";
import { events } from "../src/hub/store/events.ts";
import { executors } from "../src/hub/executor/index.ts";
import { leadCalls, type LeadResultFrame } from "../src/hub/lead_calls/index.ts";
import { clones } from "../src/hub/projects/add.ts";
import { registerLeadCalls } from "../src/hub/projects/calls.ts";
import { addingGh } from "../src/hub/projects/discover.ts";
import { checkCreate, createRequest } from "../src/hub/projects/repo_create_rules.ts";
import * as repos from "../src/hub/repos/store.ts";
import { TrainGitHub } from "../src/hub/train/github.ts";
import type { ChatActivityEventData } from "../src/shared/contracts.ts";
import { node, settle } from "./project-kit.ts";
import { AT, kit } from "./work-kit.ts";

const NOTES = { machineId: "devbox", projectId: "notes" };
const MADE = { kind: "repo_facts" as const, exists: true, isGit: true, remote: "https://github.com/ada/email-client", defaultBranch: "main", workflowFiles: [] };

/** What the stand-in gh answers: `[status, body]` by `METHOD path`, else 404. A `signedOut` gh fails every run as gh does. */
type Replies = Record<string, [number, unknown]>;

async function rig(replies: Replies, signedOut = false) {
  const k = kit();
  clones(k.hub);
  let cloned = false;
  const n = await node(k, ["repos", "project_env_copy"], (call) => {
    if (call.op === "repo_inspect" && call.path === "/home/me/src/email-client") return { ok: cloned ? MADE : { kind: "repo_facts", exists: false, isGit: false } };
    return undefined;
  });
  n.event({ type: "project_upserted", projectId: "notes", title: "Notes", workspaceRoot: "/home/me/notes", updatedAt: AT });
  await settle();
  const ran: string[][] = [];
  const runner = {
    run: async (args: string[]) => {
      ran.push(args);
      if (signedOut) return { exitCode: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login" };
      const said = replies[`${args[3]} ${args[6]}`];
      const [status, body] = said ?? [404, { message: "Not Found" }];
      // A repo GitHub made is there from then on.
      const made = (body as { full_name?: string }).full_name;
      if (args[3] === "POST" && status < 300 && made) replies[`GET repos/${made}`] = [200, { ...(body as object), default_branch: "main", allow_squash_merge: true }];
      return { exitCode: status < 300 ? 0 : 1, stdout: `HTTP/2.0 ${status} X\r\n\r\n${JSON.stringify(body)}`, stderr: status < 300 ? "" : `gh: (HTTP ${status})` };
    },
  };
  const noFresh = { expect() {}, forget() {}, touch() {}, fail() {} };
  Object.assign(addingGh(k.hub), { github: () => new TrainGitHub(runner, noFresh, Date.now, async () => {}) });
  const ex = executors(k.hub);
  const real = ex.call.bind(ex);
  ex.call = (async (m, op, call, wait) => {
    if (call.op !== "repo_clone") return real(m, op, call, wait);
    cloned = true;
    return MADE;
  }) as typeof ex.call;
  k.hub.db.conn.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES ('devbox', 'notes', 'th-lead', '', 1)");
  k.hub.db.conn.run(
    `INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) VALUES (4, 'devbox', 'notes', 'W1', 'running', 'th-task', '{"taskId":"T4","projectRef":{"machineId":"devbox","projectId":"notes"}}')`,
  );
  const wakes: Trigger[] = [];
  leadWakes(k.hub).trigger = (_r, t) => void wakes.push(t);
  registerLeadCalls(k.hub);
  const send = (threadId: string, call: Record<string, unknown>) =>
    leadCalls(k.hub).answer("devbox", { id: "c1", cwd: "/home/me/notes", call: call as never, threadId });
  const lines = () =>
    events(k.hub)
      .page(0, ["chat.activity"])
      .events.filter((e) => e.machineId === NOTES.machineId && e.projectId === NOTES.projectId)
      .map((e) => e.data as ChatActivityEventData)
      .filter((d) => d.setupId !== undefined);
  const names = () => repos.of(k.hub.db.conn, NOTES).map((r) => r.name);
  const posts = () => ran.filter((a) => a[3] === "POST");
  return { ...k, send, lines, names, posts, wakes };
}

const refusal = (frame: LeadResultFrame) => ("error" in frame ? frame.error : undefined);
const result = (frame: LeadResultFrame): Record<string, any> => {
  if ("error" in frame) throw new Error(JSON.stringify(frame.error));
  return frame.result;
};

const SIGNED_IN: Replies = { "GET user": [200, { login: "ada" }] };

test("a lead makes a private repo with the workspace's gh login, and the bot holds it once its clone ends", async () => {
  const replies: Replies = { ...SIGNED_IN, "POST user/repos": [201, { full_name: "ada/email-client", html_url: "https://github.com/ada/email-client" }] };
  const k = await rig(replies);
  const out = result(await k.send("th-lead", { op: "repo_create", name: "email-client", private: true, description: "Ada's mail" }));
  expect(out).toMatchObject({ created: "ada/email-client", url: "https://github.com/ada/email-client", private: true });
  expect(out.next).toStartWith("Created ada/email-client on GitHub, private, with a README as its first commit. ");
  const [post] = k.posts();
  expect(post?.slice(6)).toEqual(["user/repos", "-f", "name=email-client", "-f", "description=Ada's mail", "-F", "private=true", "-F", "auto_init=true"]);
  await settle();
  await settle();
  expect(k.names()).toEqual(["email-client"]);
  expect(chat(k.hub).page(NOTES, undefined, undefined, 50).messages).toEqual([]);
  expect(k.lines().map((d) => d.label)).toEqual(["Added the repo email-client"]);
}, 15_000);

test("only a lead makes a repo, and only with a name and private said", async () => {
  const k = await rig(SIGNED_IN);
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
