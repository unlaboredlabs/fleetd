// A lead proposes a new project (`project_propose`, W614, D448) against a fake node: the card its prompt becomes in
// every approval mode, what a person's Approve makes and whose it is, Deny, a clone's end and failure, and every
// refusal: to a task and to what could not be made.
import { expect, test } from "bun:test";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { approvals, PROJECT_PROPOSE_TOOL } from "../src/hub/approvals/index.ts";
import { checksDone, onThreadEvent } from "../src/hub/approvals/permissions.ts";
import { leadCalls, type LeadResultFrame } from "../src/hub/lead_calls/index.ts";
import { start as startLeadArea } from "../src/hub/project_lead/loops.ts";
import { clones } from "../src/hub/projects/add.ts";
import { registerLeadCalls } from "../src/hub/projects/calls.ts";
import { PEOPLE_ONLY } from "../src/hub/projects/people_only.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { type Answer, gh, node, ROOT, settle } from "./project-kit.ts";
import { AT, key, kit } from "./work-kit.ts";

const NOTES = { machineId: "devbox", projectId: "notes" };
const ada = key("operate", { human: true, person: { personId: "p-ada", name: "Ada" } });
const WHAT = "A new bot, once you approve. Everyone on this workspace can use it. Nothing is made before that.";

/** Notes on devbox with its lead (th-lead) and a task of it (T4, th-task), the wakes its lead gets, and its prompts. */
async function rig(answer: Answer = () => undefined) {
  const k = kit();
  // Ada is an admin: she sets the bot's approval mode (W926).
  k.hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-ada', 'Ada', 'admin', 0)");
  clones(k.hub);
  const n = await node(k, ["repos", "folder_make"], answer);
  gh(k, { "repos/acme/billing": { default_branch: "main", allow_squash_merge: true } });
  n.event({ type: "project_upserted", projectId: "notes", title: "Notes", workspaceRoot: "/home/me/notes", updatedAt: AT });
  await settle();
  const db = k.hub.db.conn;
  db.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES ('devbox', 'notes', 'th-lead', '', 1)");
  db.run(
    `INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) VALUES (4, 'devbox', 'notes', 'W1', 'running', 'th-task', '{"taskId":"T4","projectRef":{"machineId":"devbox","projectId":"notes"}}')`,
  );
  const wakes: Trigger[] = [];
  leadWakes(k.hub).trigger = (_r, t) => void wakes.push(t);
  startLeadArea(k.hub);
  registerLeadCalls(k.hub);
  const a = approvals(k.hub);
  const send = (threadId: string | undefined, call: Record<string, unknown>) =>
    leadCalls(k.hub).answer("devbox", { id: "c1", cwd: "/home/me/notes", call: call as never, ...(threadId === undefined ? {} : { threadId }) });
  /** The prompt `project_propose` is in `threadId`'s session: the card it became, or the node's answer to it. */
  const prompt = async (requestId: string, input: unknown, threadId = "th-lead") => {
    const data = { permission: { requestId, toolName: PROJECT_PROPOSE_TOOL, summary: "", input } };
    await onThreadEvent(a, { seq: 1, at: AT, type: "thread.waiting", machineId: "devbox", projectId: "notes", threadId, summary: "", data });
    await checksDone(a);
    return { card: a.listQuiet({ kind: "approval" }).find((q) => q.permission?.requestId === requestId), answer: answered(requestId) };
  };
  /** The node's answer to a prompt: allow, or deny with its words. */
  const answered = (requestId: string) => {
    const got = n.calls.filter((c) => c.op === "answer" && c.requestId === requestId).at(-1);
    return got?.op === "answer" ? [got.decision.behavior, "message" in got.decision ? got.decision.message : undefined] : undefined;
  };
  const tap = (by: typeof ada, requestId: string, decision: "approve" | "deny") => k.ok(by, "approval_answer", { requestId, decision });
  /** Every project of the machine but Notes, and whether the hub marks it Only me (it never does since D491). */
  const made = () =>
    store(k.hub)
      .projectsList()
      .filter((p) => p.projectId !== "notes")
      .map((p) => {
        const row = db.query<{ only_me: number }, [string]>("SELECT only_me FROM project_settings WHERE project_id = ?").get(p.projectId);
        return { title: p.title, path: p.workspaceRoot, onlyMe: row?.only_me === 1 };
      });
  const mode = (m: "ask" | "checker" | "yolo") => k.ok(ada, "project_approvals_set", { ...NOTES, mode: m });
  return { ...k, n, db, a, wakes, send, prompt, answered, tap, made, mode };
}

const refusal = (frame: LeadResultFrame) => ("error" in frame ? frame.error : undefined);

test("a proposal is one card in every approval mode, YOLO too, and nothing is made before a person answers it", async () => {
  const k = await rig();
  try {
    for (const [i, m] of (["ask", "checker", "yolo"] as const).entries()) {
      await k.mode(m);
      const { card, answer } = await k.prompt(`p-${i}`, { title: ` Billing ${i} ` });
      // No rule, no checker and no YOLO answered it: it waits for a person.
      expect(answer).toBeUndefined();
      expect(card?.state).toBe("open");
      expect(card?.permission?.preview).toEqual({
        server: "fleetd",
        tool: "project_propose",
        action: "write",
        title: `Create the bot “Billing ${i}”`,
        // onlyMe false for one release: an older app shows the card as New project only with it.
        input: JSON.stringify({ machineId: "devbox", onlyMe: false, path: `${ROOT}/billing-${i}`, repo: null, title: `Billing ${i}`, what: WHAT }, null, 2),
      });
    }
    expect(k.made()).toEqual([]);
    // The card's check made nothing on the machine.
    expect(k.n.calls.filter((c) => c.op === "folder_make" && !c.dryRun)).toEqual([]);
    expect(k.n.calls.filter((c) => c.op === "project_upsert")).toEqual([]);
    expect(k.db.query("SELECT COUNT(*) AS n FROM project_auto_approved").get()).toEqual({ n: 0 });
  } finally {
    k.hub.shutdown.abort();
  }
});

test("denied, nothing is made, in YOLO as in any mode; and the call itself never makes one", async () => {
  const k = await rig();
  try {
    for (const [i, m] of (["ask", "yolo"] as const).entries()) {
      await k.mode(m);
      const { card } = await k.prompt(`p-${i}`, { title: "Billing" });
      await k.tap(ada, card?.requestId as string, "deny");
      expect(k.a.get(card?.requestId as string)?.state).toBe("denied");
      expect(k.answered(`p-${i}`)?.[0]).toBe("deny");
    }
    expect(k.made()).toEqual([]);
    // No setup call makes one either: it is refused with the line that names the proposal.
    expect(refusal(await k.send("th-lead", { op: "project_setup", create: true, title: "Billing" }))?.message).toBe(`project_setup has no create. ${PEOPLE_ONLY.create}`);
    expect(PEOPLE_ONLY.create).toContain("project_propose");
    expect(k.made()).toEqual([]);
    expect(k.n.calls.filter((c) => c.op === "folder_make" && !c.dryRun)).toEqual([]);
  } finally {
    k.hub.shutdown.abort();
  }
});

test("a call after an approved runner prompt returns the result without a second card", async () => {
  const kit = await rig();
  try {
    const { card } = await kit.prompt("p-1", { title: "Bench" });
    await kit.tap(ada, card!.requestId, "approve");
    expect(kit.answered("p-1")?.[0]).toBe("allow");
    expect(await kit.send("th-lead", { op: "project_propose", title: "Bench" })).toMatchObject({ result: { created: true, title: "Bench" } });
    expect(kit.a.listQuiet({ kind: "approval" })).toHaveLength(1);
  } finally {
    kit.hub.shutdown.abort();
  }
});

test("without a runner prompt a lead's card survives a lead restart and only a person can approve", async () => {
  const kit = await rig();
  try {
    await kit.mode("yolo");
    gh(kit, { "repos/unlaboredlabs/fleetd-bench": { default_branch: "main" } });
    const sent = await kit.send("th-lead", { op: "project_propose", title: "Bench", url: "unlaboredlabs/fleetd-bench" });
    expect(sent).toMatchObject({ result: { pending: true, requestId: expect.any(String) } });
    const [card] = kit.a.listQuiet({ kind: "approval", states: ["open"] });
    expect(card?.permission?.preview?.input).toContain('"repo": "unlaboredlabs/fleetd-bench"');
    kit.db.run("UPDATE leads SET thread_id = 'th-next' WHERE thread_id = 'th-lead'");
    await kit.tap(ada, card!.requestId, "deny");
    expect(kit.n.calls.some((call) => call.op === "repo_clone")).toBe(false);
    expect(kit.wakes).toContainEqual(expect.objectContaining({ text: expect.stringContaining("denied") }));

    const proposed = await kit.send("th-next", { op: "project_propose", title: "Bench" });
    await onThreadEvent(kit.a, { seq: 2, at: AT, type: "thread.completed", machineId: "devbox", projectId: "notes", threadId: "th-next", summary: "" });
    kit.a.expirePrompts(NOTES, "th-next");
    kit.db.run("UPDATE leads SET thread_id = 'th-new' WHERE thread_id = 'th-next'");
    const [waiting] = kit.a.listQuiet({ kind: "approval", states: ["open"] });
    expect(proposed).toMatchObject({ result: { pending: true, requestId: waiting!.requestId } });
    expect(kit.made()).toEqual([]);
    await kit.tap(ada, waiting!.requestId, "approve");
    expect(kit.made()).toEqual([{ title: "Bench", path: `${ROOT}/bench`, onlyMe: false }]);
    expect(kit.wakes).toContainEqual(expect.objectContaining({ text: expect.stringContaining("Bench is a bot now") }));
    expect(kit.n.calls.some((call) => call.op === "answer")).toBe(false);
  } finally {
    kit.hub.shutdown.abort();
  }
});

test("a task can't propose a bot: its call is refused, and its prompt is no card", async () => {
  const k = await rig();
  try {
    expect(refusal(await k.send("th-task", { op: "project_propose", title: "Billing" }))?.message).toBe("project_propose is a lead's call, and T4 is a task.");
    const { card, answer } = await k.prompt("p-1", { title: "Billing" }, "th-task");
    expect([card, answer]).toEqual([undefined, undefined]);
    // A person's shell, with no session, is no lead either.
    const shell = refusal(await k.send(undefined, { op: "project_propose", title: "Billing" }));
    expect([shell?.message, shell?.fix]).toEqual(["project_propose is a bot's lead's call, from its own session.", "A person makes a bot themselves with New bot in the app."]);
    expect(k.made()).toEqual([]);
  } finally {
    k.hub.shutdown.abort();
  }
});
