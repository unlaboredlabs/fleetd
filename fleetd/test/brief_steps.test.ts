// User steps in an order's brief (proof by use, part 1): a lead writes them only while its bot checks changes on
// screens, and a hidden one stays in the hub. The risk this holds: a hidden step reaching a writer (its prompt, which
// may end up in a PR or commit) or a reviewer, or its own brief_read.
import { expect, test } from "bun:test";
import { renderLeadDigest } from "../src/hub/leads/digest.ts";
import { proofSteps } from "../src/hub/leads/steps.ts";
import { registerLeadCalls } from "../src/hub/leads/calls.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { leadCalls as answerer } from "../src/hub/lead_calls/index.ts";
import { workstreamsList } from "../src/hub/orders/workstreams.ts";
import { setProofByUse } from "../src/hub/project_lead/store.ts";
import { memberPrompt } from "../src/hub/reviews/panel.ts";
import { reviewPrompt } from "../src/hub/reviews/rules.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { prompts } from "../src/hub/prompts/store.ts";
import { leadCall } from "../src/hub/tasks/calls.ts";
import type { Brief, Change } from "../src/shared/contracts.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";

const SECRET = "type 400 characters into the name: the field stops at 200";
const brief: Brief = {
  goal: "Sign in to Claude from Settings › AI",
  why: "The person asked for it.",
  pointers: [],
  constraints: [],
  doneWhen: ["The row shows Connected"],
  steps: [
    { text: "open Settings › AI" },
    { text: "click Sign in on Claude: the row shows Connected" },
    { text: SECRET, hidden: true },
    { text: "quit and reopen the app: the row still shows Connected", hidden: false },
  ],
};

test("a hidden step never reaches a writer's prompt, its brief_read or a reviewer; the proof run gets it", async () => {
  const k = tasksKit();
  setProofByUse(k.hub.db.conn, P, true);
  expect(workstreams(k.hub).briefCreate(P, k.w.workstreamId, brief).next).toStartWith("Brief set.");
  // The hub keeps it, for the person and the proof run alone.
  expect(proofSteps(k.hub, k.w.workstreamId)).toEqual([
    { text: "open Settings › AI" },
    { text: "click Sign in on Claude: the row shows Connected" },
    { text: SECRET, hidden: true },
    { text: "quit and reopen the app: the row still shows Connected" },
  ]);

  void k.t.run();
  await k.spawn("Claude sign-in");
  await until(() => k.ports.launches.length === 1);
  const launched = JSON.stringify(k.ports.launches[0]!.request);
  expect(launched).toContain("A user will try this before it merges:");
  expect(launched).toContain("2. click Sign in on Claude: the row shows Connected");
  expect(launched).toContain("3. quit and reopen the app");
  expect(launched).not.toContain("400 characters");

  const task = { projectRef: P, by: "lead:lab-a/p1", agent: { kind: "task" as const, taskId: "T1" } };
  const read = JSON.stringify(await leadCall(k.hub, k.t, task, { op: "brief_read" }));
  expect(read).toContain("click Sign in on Claude");
  expect(read).not.toContain("400 characters");

  // What the train hands its reviewers.
  const steps = new HubHost(k.hub).workstreamSteps(k.w.workstreamId);
  expect(steps).toHaveLength(3);
  const set = prompts(k.hub.db).current(P);
  const change = { prUrl: "https://github.com/acme/shop/pull/7", repo: "acme/shop", prNumber: 7, headSha: "abc" } as Change;
  for (const text of [reviewPrompt(set, change, undefined, "", undefined, { goal: brief.goal, steps }), memberPrompt(set, change, { mode: "single", goal: brief.goal, steps })]) {
    expect(text).toContain("1. open Settings › AI");
    expect(text).not.toContain("400 characters");
  }
  k.hub.shutdown.abort();
});

test("off, the default, a lead isn't asked for steps and those it sends are dropped; on, it hides 2 at most", () => {
  const k = tasksKit();
  const digest = (on: boolean) =>
    renderLeadDigest({ projectRef: P, title: "Shop", at: "now", workstreams: [], openRequests: [], decisions: [], facts: new Map(), proofByUse: on });
  expect(digest(false)).not.toContain("steps");
  expect(digest(true)).toContain("Checks on screens: on.");

  expect(workstreams(k.hub).briefCreate(P, k.w.workstreamId, brief).next).toStartWith("Brief set. Steps dropped: this bot doesn't check changes on screens.");
  expect(proofSteps(k.hub, k.w.workstreamId)).toBeNull();

  setProofByUse(k.hub.db.conn, P, true);
  const hidden = brief.steps!.map((s) => ({ ...s, hidden: true }));
  expect(() => workstreams(k.hub).briefCreate(P, k.w.workstreamId, { ...brief, steps: hidden })).toThrow("4 steps are hidden; hide 2 at most");
  // Turned off again, the steps an order kept run no more.
  workstreams(k.hub).briefCreate(P, k.w.workstreamId, brief);
  expect(proofSteps(k.hub, k.w.workstreamId)).toHaveLength(4);
  setProofByUse(k.hub.db.conn, P, false);
  expect(proofSteps(k.hub, k.w.workstreamId)).toBeNull();
  k.hub.shutdown.abort();
});

test("steps the hub refuses open no order: a lead's retry leaves no orphan draft", async () => {
  const k = tasksKit();
  registerLeadCalls(k.hub);
  setProofByUse(k.hub.db.conn, P, true);
  const open = () => workstreamsList(k.hub.db.conn, { projectRef: P, limit: 50 }).length;
  const before = open();
  const hidden = brief.steps!.map((s) => ({ ...s, hidden: true }));
  const res = await answerer(k.hub).answer(P.machineId, { id: "c1", cwd: "/home/me/shop", call: { op: "brief_create", text: "Add Claude sign-in", brief: { ...brief, steps: hidden } } });
  expect("error" in res && res.error.message).toContain("hide 2 at most");
  expect(open()).toBe(before);
  k.hub.shutdown.abort();
});
