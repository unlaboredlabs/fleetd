// hub/work: claims and their ends, the in-flight view, and work_claim / work_list / work_done through the registry
// (tools_tests.rs). The repo is on a host that isn't GitHub.
import { expect, test } from "bun:test";
import type { Hub } from "../src/hub/api/hub.ts";
import type { Caller } from "../src/hub/api/registry.ts";
import { events } from "../src/hub/store/events.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { changeRecords } from "../src/hub/train/index.ts";
import { work } from "../src/hub/work/index.ts";
import { start } from "../src/hub/work/loops.ts";
import { type WorkScope } from "../src/hub/work/store.ts";
import { settle } from "../src/hub/work/tools.ts";
import type { HubEventType, ProjectRef, Task, WorkClaimInput } from "../src/shared/contracts.ts";
import { AT, key, kit, project } from "./work-kit.ts";

const REMOTE = "git@gitlab.example.com:acme/shop.git";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const shop: WorkScope = { repoKey: "gitlab.example.com/acme/shop", base: "main" };
const shopRef: ProjectRef = { machineId: "devbox", projectId: "shop" };

function rig() {
  const k = kit(1_792_922_400_000);
  start(k.hub);
  k.hub.shutdown.abort();
  return k;
}

const operate = (name: string, human = false): Caller => key("operate", { name, human });

async function eventsOf(hub: Hub, type: HubEventType) {
  return (await events(hub).wait({ cursor: 0, types: [type], timeoutSec: 0 })).events;
}

function task(hub: Hub, r: ProjectRef, title: string, extra: Partial<Task> = {}): Task {
  return TaskRecords.create(hub.db.conn, {
    taskId: "T1",
    projectRef: r,
    workstreamId: "W1",
    title,
    kind: "write",
    prompt: "do it",
    state: "running",
    attempt: 1,
    createdAt: AT,
    ...extra,
  } as Task);
}

const ids = (answer: any) => answer.matches.map((m: any) => [m.item.id, m.strength]);

test("in-flight work keeps the newest 200 changes before filtering and reflects changes to a warm view", () => {
  const { hub } = rig();
  work(hub).bindProject(shopRef, shop);
  const records = changeRecords(hub);
  const add = (prNumber: number, state: "queued" | "merged" | "refused") => records.create({
    changeId: `X${prNumber}`,
    projectRef: shopRef,
    workstreamId: "W1",
    branch: `feature-${prNumber}`,
    repo: "acme/shop",
    prNumber,
    prUrl: `https://github.com/acme/shop/pull/${prNumber}`,
    headSha: SHA,
    state,
    reviews: [],
    createdAt: AT,
    updatedAt: AT,
  });
  add(1, "queued");
  add(2, "refused");
  for (let number = 3; number <= 200; number++) add(number, "merged");
  const latest = add(201, "queued");
  const current = () => work(hub).inFlightStored(shop).map((item) => [item.id, item.state]);
  expect(current()).toEqual([["X201", "queued"], ["X2", "refused"]]);
  expect(current()).toEqual([["X201", "queued"], ["X2", "refused"]]);
  records.put({ ...latest, state: "merged" });
  expect(current()).toEqual([["X2", "refused"]]);
});

test("an exact match is taken, and only a human key claims it anyway", async () => {
  const k = rig();
  const [laptop, desktop, robot] = [operate("laptop"), operate("desktop", true), operate("robot")];
  work(k.hub).bindProject(shopRef, shop);
  task(k.hub, shopRef, "search box on the header", { branch: "fleetd/T1-search" });
  const claim = (who: Caller, input: object) => k.ok(who, "work_claim", { repo: REMOTE, ...input });
  await claim(laptop, { title: "dark mode toggle", keys: [{ issue: "SHOP-12" }] });
  const t = await claim(desktop, { title: "header search", branch: "fleetd/T1-search" });
  expect([t.status, t.claim, t.message]).toEqual([
    "taken",
    undefined,
    "taken by T1 (an agent of devbox/shop): search box on the header (same branch fleetd/T1-search; 2 shared words: header, search)",
  ]);
  expect(t.next).toContain("Tell the user");
  const written = await claim(desktop, { title: "SHOP-12: theme switch" });
  expect([written.status, ids(written)[0]]).toEqual(["possible_duplicate", ["C1", "strong"]]);
  const person = await claim(desktop, { title: "theme switch", keys: [{ issue: "SHOP-12" }] });
  expect([person.status, ids(person)[0]]).toEqual(["taken", ["C1", "exact"]]);
  const agent = await claim(robot, { title: "theme switch", keys: [{ issue: "SHOP-12" }], anyway: true });
  expect(agent.status).toBe("taken");
  expect(agent.next).toContain("Only a person can claim taken work, with a human key");
  const own = await claim(robot, { title: "header search", branch: "fleetd/T1-search" });
  expect([own.status, own.message, own.claim, ids(own).some(([id]: string[]) => id === "T1")]).toEqual(["yours", "yours (task T1)", undefined, false]);
  const anyway = await claim(desktop, { title: "theme switch", keys: [{ issue: "SHOP-12" }], anyway: true });
  expect([anyway.status, anyway.claim.claimId, anyway.claim.owner.kind]).toEqual(["claimed", "C2", "human_session"]);
  expect((await eventsOf(k.hub, "work.claimed"))[1]?.summary).toContain("anyway, though C1 holds it");
});

test("a call names a repo or a known bot; work_done ends the owner's claim and a human key may end anyone's", async () => {
  const k = rig();
  const [laptop, robot, phone] = [operate("laptop"), operate("robot"), operate("phone", true)];
  expect(await k.refused(laptop, "work_list", {})).toBe("invalid");
  expect(await k.refused(laptop, "work_claim", { projectRef: shopRef, title: "x" })).toBe("not_found");
  const bad = await k.call(laptop, "work_list", { repo: " " });
  expect("error" in bad && bad.error.kind === "tool" && bad.error.error.message).toContain("is not a git remote");
  await k.ok(laptop, "work_claim", { repo: REMOTE, title: "dark mode toggle" });
  await k.ok(laptop, "work_claim", { repo: REMOTE, title: "search box" });
  expect(await k.refused(robot, "work_done", { claimId: "C1", outcome: "landed" })).toBe("forbidden");
  const landed = await k.ok(laptop, "work_done", { claimId: "C1", outcome: "landed", landing: SHA });
  expect([landed.claim.state, landed.claim.end.landing]).toEqual(["landed", SHA]);
  const twice = await k.call(laptop, "work_done", { claimId: "C1", outcome: "dropped" });
  expect("error" in twice && twice.error.kind === "tool" && twice.error.error.message).toContain("already ended: landed");
  const dropped = await k.ok(phone, "work_done", { claimId: "C2", outcome: "dropped", reason: "done in another PR" });
  expect([dropped.claim.state, dropped.claim.end.reason]).toEqual(["released", "done in another PR"]);
  expect(await k.refused(laptop, "work_done", { claimId: "C9", outcome: "dropped" })).toBe("not_found");
  expect((await eventsOf(k.hub, "work.ended")).length).toBe(2);
});

test("a person ends another key's claim only where they may operate; a claim of no bot's, only when that is everywhere", async () => {
  const k = rig();
  const far: ProjectRef = { machineId: "m2", projectId: "far" };
  for (const r of [shopRef, far]) {
    project(k.hub, r);
    work(k.hub).bindProject(r, shop);
  }
  const [robot, ada] = [operate("robot"), operate("ada-desk", true)];
  const cy: Caller = { ...operate("cy-desk", true), grants: [{ role: "operate", machines: ["devbox"] }, { role: "read", machines: ["m2"] }] };
  const claimed = async (by: Caller, title: string, projectRef?: ProjectRef): Promise<string> =>
    (await k.ok(by, "work_claim", { ...(projectRef ? { projectRef } : { repo: REMOTE }), title })).claim.claimId;
  const [there, here, nowhere, own] = [await claimed(robot, "dark mode toggle", far), await claimed(robot, "search box", shopRef), await claimed(robot, "payment form"), await claimed(cy, "footer links")];
  const done = async (by: Caller, claimId: string) => {
    const out = await k.call(by, "work_done", { claimId, outcome: "dropped" });
    return "error" in out ? (out.error.kind === "tool" ? [out.error.error.code, out.error.error.message, out.error.error.fix] : [out.error.kind]) : (out.output as { claim: { state: string } }).claim.state;
  };
  expect((await done(cy, there)).slice(0, 2)).toEqual(["forbidden", "This key has no operate grant on machine m2."]);
  expect(await done(cy, nowhere)).toEqual(["forbidden", `${nowhere} is held by another key.`, "Only its owner, or a person's human key that may operate every machine, can end it."]);
  expect([work(k.hub).get(there)?.state, work(k.hub).get(nowhere)?.state]).toEqual(["active", "active"]);
  // Where they may operate, and their own; a person who may operate everywhere ends the others.
  for (const id of [here, own]) expect(await done(cy, id)).toBe("released");
  for (const id of [there, nowhere]) expect(await done(ada, id)).toBe("released");
});

test("a claim saved while another was checked refuses it", async () => {
  const k = rig();
  const [laptop, desktop] = [operate("laptop"), operate("desktop")];
  const before = await work(k.hub).inFlight(shop);
  expect((await k.ok(laptop, "work_claim", { repo: REMOTE, title: "theme switch", branch: "ada/dark-mode" })).status).toBe("claimed");
  const input = { repo: REMOTE, title: "dark mode toggle", branch: "ada/dark-mode" } as WorkClaimInput;
  const second = settle(k.hub, desktop, input, shop, before);
  expect([second.status, second.claim, second.matches[0]?.item.id, work(k.hub).get("C2")]).toEqual(["taken", undefined, "C1", undefined]);
  expect(settle(k.hub, desktop, { repo: REMOTE, title: "search box", branch: "ada/search" } as WorkClaimInput, shop, before).status).toBe("claimed");
});
