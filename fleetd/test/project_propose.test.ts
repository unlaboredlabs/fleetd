// A lead proposes a new project (`project_propose`, W614, D448) against a fake node: the card its prompt becomes in
// every approval mode, the id it reserves and how the card ends, what a person's Approve makes and whose it is, Deny, a clone's end and failure, and every
// refusal: to a task and to what could not be made.
import { expect, test } from "bun:test";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { approvals, PROJECT_PROPOSE_TOOL } from "../src/hub/approvals/index.ts";
import { chatItem } from "../src/hub/approvals/outcome.ts";
import { answerPrompt, checksDone, onThreadEvent, settleProposal } from "../src/hub/approvals/permissions.ts";
import { isChatVisible, visibleChatSql } from "../src/hub/chat/rules.ts";
import { events } from "../src/hub/store/events.ts";
import { leadCalls, type LeadResultFrame } from "../src/hub/lead_calls/index.ts";
import { start as startLeadArea } from "../src/hub/project_lead/loops.ts";
import { clones } from "../src/hub/projects/add.ts";
import { registerLeadCalls } from "../src/hub/projects/calls.ts";
import { PEOPLE_ONLY } from "../src/hub/projects/people_only.ts";
import { executors } from "../src/hub/executor/index.ts";
import { settleInterrupted } from "../src/hub/projects/propose.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { ChatItem, HumanRequest, ToolPreview } from "../src/shared/contracts.ts";
import type { SessionCall, SessionReplyFrame } from "../src/shared/sessions.ts";
import { isChatVisible as isVisibleInApps } from "../../app/desktop/src/shared/chatActivity.ts";
import { proposal } from "../../app/desktop/src/shared/proposal.ts";
import { type Answer, gh, node, ROOT, settle } from "./project-kit.ts";
import { AT, key, kit } from "./work-kit.ts";

const NOTES = { machineId: "devbox", projectId: "notes" };
const ada = key("operate", { human: true, person: { personId: "p-ada", name: "Ada" } });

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

/** What a card shows, as the apps read it. */
const shown = (r: HumanRequest | undefined) => proposal(r?.permission?.preview as ToolPreview);
const cloned = (call: SessionCall): SessionReplyFrame["result"] | undefined =>
  call.op === "repo_clone" ? { ok: { kind: "repo_facts", exists: true, isGit: true, remote: "git@github.com:acme/billing.git", defaultBranch: "main", workflowFiles: [] } } : undefined;

test("the card reserves the bot's id, the bot made has it, and the card then says the bot is there", async () => {
  const k = await rig();
  try {
    const { card } = await k.prompt("p-1", { title: "Garden" });
    const id = shown(card)?.projectId as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/u);
    const other = (await k.prompt("p-2", { title: "Garden" })).card;
    expect(shown(other)?.projectId).not.toBe(id);
    // A lead can't pick it: only what the hub put on the card counts.
    const forged = (await k.prompt("p-3", { title: "Kitchen", projectId: "notes" })).card;
    expect(shown(forged)?.projectId).toMatch(/^[0-9a-f-]{36}$/u);
    await k.tap(ada, forged!.requestId, "approve");
    const bot = store(k.hub).projectsList().find((p) => p.title === "Kitchen");
    expect(bot?.projectId).toBe(shown(forged)?.projectId as string);
    expect(k.a.get(forged!.requestId)).toMatchObject({ state: "ran", finishedAt: expect.any(String) });
    expect(k.answered("p-3")?.[0]).toBe("allow");
  } finally {
    k.hub.shutdown.abort();
  }
});

test("a repo's card is approved while it clones, with the clone's id the bot's, and ran once the bot is there", async () => {
  const k = await rig(cloned);
  try {
    const { card } = await k.prompt("p-1", { title: "Billing", url: "acme/billing" });
    const id = shown(card)?.projectId as string;
    await k.tap(ada, card!.requestId, "approve");
    for (let i = 0; i < 100 && k.a.get(card!.requestId)?.state === "approved"; i++) await settle();
    expect(k.a.get(card!.requestId)?.state).toBe("ran");
    expect(store(k.hub).projectsList().find((p) => p.title === "Billing")?.projectId).toBe(id);
    const progress = events(k.hub).page(0, ["project.clone_progress", "project.added"]).events.map((e) => (e.data as { addId?: string }).addId);
    expect(new Set(progress.filter((x) => x !== undefined))).toEqual(new Set([id]));
  } finally {
    k.hub.shutdown.abort();
  }
});

test("with the card's machine gone the bot is made where a new one is placed then, and the card says where", async () => {
  for (const url of [undefined, "acme/billing"]) {
    const k = await rig(cloned);
    try {
      const { card } = await k.prompt("p-1", { title: "Billing", ...(url === undefined ? {} : { url }) });
      expect(shown(card)?.machineId).toBe("devbox");
      const roots = { ok: { kind: "repos", cloneRoot: "/srv/src", repos: [], projectsRoot: "/srv/bots" } } as const;
      await node(k, ["repos", "folder_make"], (call) => (call.op === "repo_scan" ? (roots as never) : cloned(call)), "attic");
      executors(k.hub).detach("devbox");
      await k.tap(ada, card!.requestId, "approve");
      for (let i = 0; i < 100 && k.a.get(card!.requestId)?.state === "approved"; i++) await settle();
      const now = k.a.get(card!.requestId);
      expect(now?.state).toBe("ran");
      const { projectId, title } = shown(card)!;
      expect(shown(now)).toEqual({ projectId, title, repo: url, machineId: "attic", path: url === undefined ? "/srv/bots/billing" : "/srv/src/billing" });
      expect(store(k.hub).projectsList().find((p) => p.projectId === projectId)).toMatchObject({ machineId: "attic", workspaceRoot: shown(now)?.path });
    } finally {
      k.hub.shutdown.abort();
    }
  }
});

test("with no machine left to take it, the card says the bot was not made", async () => {
  const k = await rig();
  try {
    const { card } = await k.prompt("p-1", { title: "Garden" });
    executors(k.hub).detach("devbox");
    await k.tap(ada, card!.requestId, "approve");
    const failed = k.a.get(card!.requestId);
    expect([failed?.state, failed?.evidence?.split("\n")[0]]).toEqual(["failed", "No computer is online."]);
    expect(k.made()).toEqual([]);
  } finally {
    k.hub.shutdown.abort();
  }
});

test("a clone that fails ends the card with a plain reason first, and a late answer neither reopens nor rewords it", async () => {
  const k = await rig((call) => (call.op === "repo_clone" ? { err: { code: "failed", message: "remote: Repository not found." } as never } : undefined));
  try {
    const { card } = await k.prompt("p-1", { title: "Billing", url: "acme/billing" });
    await k.tap(ada, card!.requestId, "approve");
    for (let i = 0; i < 100 && k.a.get(card!.requestId)?.state === "approved"; i++) await settle();
    const failed = k.a.get(card!.requestId)!;
    expect(failed.state).toBe("failed");
    const [plain, rest] = failed.evidence!.split("\n");
    expect(plain).toBe("GitHub didn't let fleetd open acme/billing.");
    expect(rest).toContain("gh auth login");
    expect(chatItem(failed)).toMatchObject({ state: "failed", note: plain });
    await answerPrompt(k.a, { ...failed, state: "approved" }, undefined);
    expect(k.a.get(card!.requestId)).toEqual(failed);
    expect(settleProposal(k.a, card!.requestId)).toBeUndefined();
    expect(k.a.get(card!.requestId)?.state).toBe("failed");
    expect(k.made()).toEqual([]);
  } finally {
    k.hub.shutdown.abort();
  }
});

test("a bot that can't be made says why in plain words on its card, and at length to its lead", async () => {
  let taken = false;
  const k = await rig((call) => (call.op === "folder_make" && taken ? { err: { code: "invalid", message: `folder not empty: ${call.path}` } } : undefined));
  try {
    const { card } = await k.prompt("p-1", { title: "Garden" });
    taken = true;
    await k.tap(ada, card!.requestId, "approve");
    const failed = k.a.get(card!.requestId)!;
    expect([failed.state, failed.evidence?.split("\n")[0]]).toEqual(["failed", "Its folder is already taken."]);
    expect(k.answered("p-1")?.[0]).toBe("deny");
    expect(k.answered("p-1")?.[1]).toContain(`${ROOT}/garden on devbox already holds files`);
    expect(k.answered("p-1")?.[1]).not.toContain("\n");
  } finally {
    k.hub.shutdown.abort();
  }
});

test("a go-ahead its session never got is given when it asks again, with no second card or bot", async () => {
  const k = await rig();
  try {
    const { card } = await k.prompt("p-1", { title: "Garden" });
    const deliver = k.a.deps.nodes.answerPermission;
    k.a.deps.nodes.answerPermission = async () => {
      throw Object.assign(new Error("devbox is offline"), { reason: "offline" });
    };
    await k.tap(ada, card!.requestId, "approve");
    expect(k.a.get(card!.requestId)?.state).toBe("ran");
    k.a.deps.nodes.answerPermission = deliver;
    expect((await k.prompt("p-1", { title: "Garden" })).answer?.[0]).toBe("allow");
    expect(k.a.listQuiet({ kind: "approval" })).toHaveLength(1);
    expect(k.made()).toHaveLength(1);
  } finally {
    k.hub.shutdown.abort();
  }
});

test("after a restart an approved card ends as its bot did, and one from before ids were reserved stays", async () => {
  const k = await rig();
  try {
    const approved = async (id: string, title: string, url?: string) => {
      const { card } = await k.prompt(id, { title, ...(url === undefined ? {} : { url }) });
      return k.a.changeFrom(card!.requestId, "open", (r) => void (r.state = "approved"));
    };
    const there = await approved("p-1", "Garden");
    k.n.event({ type: "project_upserted", projectId: shown(there)?.projectId, title: "Garden", workspaceRoot: `${ROOT}/garden`, updatedAt: AT });
    const gone = await approved("p-2", "Kitchen");
    const cut = await approved("p-3", "Billing", "acme/billing");
    const old = await approved("p-4", "Old");
    k.a.changeFrom(old.requestId, "approved", (r) => {
      const { projectId: _, ...before } = JSON.parse(r.permission!.preview!.input);
      r.permission!.preview!.input = JSON.stringify(before);
    });
    await settle();
    settleInterrupted(k.hub);
    const now = (r: HumanRequest) => [k.a.get(r.requestId)?.state, k.a.get(r.requestId)?.evidence];
    expect(now(there)).toEqual(["ran", undefined]);
    expect(now(gone)).toEqual(["failed", "fleetd restarted before it was made."]);
    expect(now(cut)).toEqual(["failed", "fleetd restarted while cloning acme/billing."]);
    expect(now(old)).toEqual(["approved", undefined]);
  } finally {
    k.hub.shutdown.abort();
  }
});

test("an answered bot card stays in the chat, by the row's SQL as by the rule, and an older one leaves it", async () => {
  const k = await rig();
  try {
    const { card } = await k.prompt("p-1", { title: "Garden" });
    const item = chatItem(card!);
    const old = structuredClone(item) as Extract<ChatItem, { kind: "command_approval" }>;
    const { projectId: _, ...before } = JSON.parse(old.permission!.preview!.input);
    // A title can't pass for the id.
    old.permission!.preview!.input = JSON.stringify({ ...before, title: '"projectId":' });
    // Answered on a workspace of several people, any card stays: it says who answered it.
    const theirs = { ...old, byPerson: { personId: "P2", name: "Ada" } };
    for (const state of ["open", "approved", "denied", "ran", "failed"] as const) {
      for (const [m, stays] of [[item, true], [old, state === "open"], [theirs, true]] as const) {
        const message = { author: "lead" as const, item: { ...m, state } as ChatItem };
        const { v } = k.db.query<{ v: number }, [string]>(`SELECT ${visibleChatSql("d")} AS v FROM (SELECT ?1 AS d)`).get(JSON.stringify(message))!;
        expect([state, isChatVisible(message), isVisibleInApps(message), v === 1]).toEqual([state, stays, stays, stays]);
      }
    }
  } finally {
    k.hub.shutdown.abort();
  }
});
