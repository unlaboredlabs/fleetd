// The train's records and `changes_list`: Changes numbered per hub and lined
// up per repo, drafts at the back, the newest open one per PR, and the list filtered by grant.
import { expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { Registry, type Caller } from "../src/hub/api/registry.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { ChangeRecords, DRAFT } from "../src/hub/train/records.ts";
import { time } from "../src/hub/time/index.ts";
import { trainArea } from "../src/hub/train/index.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import type { Change } from "../src/shared/contracts.ts";

const AT = "2026-10-22T10:00:00.000Z";
const SHA = "a".repeat(40);

function change(project: string, n: number, extra: Partial<Change> = {}): Change {
  return {
    changeId: "X0",
    projectRef: { machineId: "devbox", projectId: project },
    repo: "Acme/Web",
    prNumber: n,
    prUrl: `https://github.com/acme/web/pull/${n}`,
    branch: `fleetd/T${n}-x`,
    workstreamId: "W1",
    headSha: SHA,
    state: "queued",
    reviews: [],
    createdAt: AT,
    updatedAt: AT,
    ...extra,
  };
}

test("close checks queued PRs before refusing: a closed draft no longer blocks its order", async () => {
  const { hub, done } = testHub();
  try {
    const orders = workstreams(hub);
    const { workstreamId } = orders.open({ projectRef: PROJECT, text: "Pricing", clientRequestId: "pricing", channel: "app", by: "human" });
    const { train } = trainArea(hub);
    const draft = train.records.create(change("web", 7, { workstreamId, projectRef: PROJECT, lastError: DRAFT }));
    const close = () => orders.close(PROJECT, workstreamId, "superseded", "lead");
    train.github.pull = async () => { throw new Error("GitHub unavailable"); };
    await expect(close()).rejects.toThrow("#7 queued");
    let state = "open";
    train.github.pull = async () => ({ number: 7, title: "Pricing", draft: true, state, merged: false, head: { ref: draft.branch, sha: SHA }, base: { ref: "main" }, labels: [] });
    await expect(close()).rejects.toThrow("#7 queued");
    state = "closed";
    // A closing keyword is the sweep's to undo. A close request never reopens anything on GitHub.
    train.github.closedBy = async () => "#8";
    await expect(close()).rejects.toThrow("#7 queued");
    train.github.closedBy = async () => undefined;
    expect(await close()).toMatchObject({ state: "done" });
    expect(train.records.get(draft.changeId)).toMatchObject({ state: "abandoned", lastError: "was closed" });
    expect(train.records.unlanded(PROJECT, workstreamId)).toEqual([]);
  } finally {
    time(hub).flush();
    done();
  }
});

test("changes_list is a local snapshot: close reconciles a queued PR and the next list reflects it", async () => {
  const { hub, done } = testHub();
  try {
    const tools = new Registry();
    registerAll(tools);
    const queued = () => tools.call(hub, caller("read"), "changes_list", { projectRef: PROJECT, state: "queued" });
    const orders = workstreams(hub);
    const { workstreamId } = orders.open({ projectRef: PROJECT, text: "Pricing", clientRequestId: "pricing", channel: "app", by: "human" });
    const { train } = trainArea(hub);
    const c = train.records.create(change("web", 7, { workstreamId, projectRef: PROJECT }));
    let reads = 0;
    train.github.pull = async () => {
      reads++;
      return { number: 7, title: "Pricing", draft: false, state: "closed", merged: false, head: { ref: c.branch, sha: SHA }, base: { ref: "main" }, labels: [] };
    };
    train.github.closedBy = async () => undefined;
    expect(await queued()).toMatchObject({ output: { changes: [{ prNumber: 7, state: "queued" }] } });
    expect(reads).toBe(0);
    expect(train.records.get(c.changeId)).toEqual(c);
    expect(await orders.close(PROJECT, workstreamId, "superseded", "lead")).toMatchObject({ state: "done" });
    expect(reads).toBe(1);
    const closed = train.records.get(c.changeId);
    expect(closed).toMatchObject({ state: "abandoned", lastError: "was closed" });
    expect(await queued()).toMatchObject({ output: { changes: [] } });
    expect(reads).toBe(1);
    expect(train.records.get(c.changeId)).toEqual(closed);
  } finally {
    time(hub).flush();
    done();
  }
});

function lab() {
  const hub = new Hub({ home: "/nonexistent", listen: { host: "127.0.0.1", port: 0 } }, HubDb.memory(), { now: () => Date.parse(AT) });
  const tools = new Registry();
  registerAll(tools);
  return { hub, tools, records: new ChangeRecords(hub.db) };
}

test("changes_list filters by grant, and lists a bot that was another person's Only me one (D491)", async () => {
  const { hub, tools, records } = lab();
  records.create(change("web", 7));
  records.create(change("inbox", 8));
  hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES ('P1', 'Owner', 'owner', 1), ('P2', 'Sam', 'member', 2)").run();
  hub.db.conn.query("INSERT INTO project_settings (machine_id, project_id, only_me, owner_person) VALUES ('devbox', 'inbox', 1, 'P2')").run();
  const owner: Caller = { keyId: "k", name: "k", prefix: "fld_aaaaaa", grants: [{ role: "read", machines: "*" }], createdAt: AT };
  const out = await tools.call(hub, owner, "changes_list", {});
  expect("output" in out && (out.output as any).changes.map((c: Change) => c.changeId).sort()).toEqual(["X1", "X2"]);
  const sam: Caller = { ...owner, kind: "human", person: { personId: "P2", name: "Sam" } };
  const theirs = await tools.call(hub, sam, "changes_list", { limit: 1 });
  expect("output" in theirs && (theirs.output as any)).toMatchObject({ changes: [{}], truncated: true });
  const elsewhere: Caller = { ...owner, grants: [{ role: "read", machines: ["other"] }] };
  const none = await tools.call(hub, elsewhere, "changes_list", { projectRef: { machineId: "devbox", projectId: "web" } });
  expect("error" in none && none.error.kind === "tool" && none.error.error.code).toBe("forbidden");
  const bad = await tools.call(hub, owner, "changes_list", { limit: 500 });
  expect("error" in bad && bad.error.kind).toBe("invalid");
});
