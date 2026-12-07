// hub/work: claims and their ends, the in-flight view, and work_claim / work_list / work_done through the registry
// (tools_tests.rs). The repo is on a host that isn't GitHub.
import { expect, test } from "bun:test";
import type { Hub } from "../src/hub/api/hub.ts";
import type { Caller } from "../src/hub/api/registry.ts";
import { events } from "../src/hub/store/events.ts";
import { parseMs } from "../src/hub/store/time.ts";
import { sweep } from "../src/hub/sweep/index.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { CLAIM_TTL_MS, EXPIRED_SHOWN_MS, type NewClaim, work } from "../src/hub/work/index.ts";
import { start } from "../src/hub/work/loops.ts";
import { type WorkScope } from "../src/hub/work/store.ts";
import { settle } from "../src/hub/work/tools.ts";
import type { HubEventType, ProjectRef, Task, WorkClaimInput } from "../src/shared/contracts.ts";
import { AT, key, kit } from "./work-kit.ts";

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

function newClaim(scope: WorkScope, title: string): NewClaim {
  return {
    scope,
    owner: { kind: "human_session", keyId: "k7", label: "laptop" },
    title,
    keys: [{ issue: "SHOP-12" }],
    branch: "ada/dark-mode",
    paths: ["app/theme.ts"],
    authorEmail: "ada@example.com",
  };
}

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


test("a claim is numbered, good for 12 hours and announced", async () => {
  const { hub } = rig();
  const w = work(hub);
  const claim = w.claim(newClaim(shop, "dark mode toggle in settings"));
  expect([claim.claimId, claim.state, claim.repoKey]).toEqual(["C1", "active", "gitlab.example.com/acme/shop"]);
  expect(parseMs(claim.expiresAt)! - parseMs(claim.createdAt)!).toBe(CLAIM_TTL_MS);
  expect(w.get("C1")).toEqual(claim);
  expect(w.claim(newClaim(shop, "search box")).claimId).toBe("C2");
  const claimed = await eventsOf(hub, "work.claimed");
  expect(claimed.map((e) => e.data)).toMatchObject([
    { claimId: "C1", repoKey: "gitlab.example.com/acme/shop", ownerKind: "human_session", state: "active" },
    { claimId: "C2" },
  ]);
});

test("the sweep expires a claim not renewed, and the view keeps it a day", async () => {
  const { hub, clock } = rig();
  const w = work(hub);
  const stale = w.claim(newClaim(shop, "dark mode toggle"));
  clock.ms += 6 * 3_600_000;
  const fresh = w.claim(newClaim(shop, "search box"));
  clock.ms += 6 * 3_600_000;
  await sweep(hub).runOnce();
  expect([w.get(stale.claimId)!.state, w.get(fresh.claimId)!.state]).toEqual(["expired", "active"]);
  const ended = await eventsOf(hub, "work.ended");
  expect(ended.map((e) => e.data)).toMatchObject([{ claimId: "C1", state: "expired", reason: "not renewed for 12 h" }]);
  await sweep(hub).runOnce();
  expect((await eventsOf(hub, "work.ended")).length).toBe(1);
  expect((await w.inFlight(shop)).map((i) => [i.id, i.state])).toEqual([
    ["C2", "active"],
    ["C1", "expired"],
  ]);
  clock.ms += EXPIRED_SHOWN_MS;
  await sweep(hub).runOnce();
  expect((await w.inFlight(shop)).map((i) => [i.id, i.state])).toEqual([["C2", "expired"]]);
});

const ids = (answer: any) => answer.matches.map((m: any) => [m.item.id, m.strength]);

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

test("a strong match refuses once until notDuplicateOf says why, and weak ones are listed", async () => {
  const k = rig();
  const [laptop, desktop] = [operate("laptop"), operate("desktop")];
  await k.ok(laptop, "work_claim", { repo: REMOTE, title: "dark mode toggle in settings" });
  const strong = await k.ok(desktop, "work_claim", { repo: REMOTE, title: "add a dark mode toggle to the settings page" });
  expect([strong.status, ids(strong)]).toEqual(["possible_duplicate", [["C1", "strong"]]]);
  expect(strong.next).toContain('notDuplicateOf: ["C1"]');
  expect(await k.refused(desktop, "work_claim", { repo: REMOTE, title: "x", notDuplicateOf: ["C1"] })).toBe("invalid");
  const through = await k.ok(desktop, "work_claim", {
    repo: REMOTE,
    title: "add a dark mode toggle to the settings page",
    notDuplicateOf: ["C1"],
    notDuplicateWhy: "C1 is the mobile app's settings",
  });
  expect([through.status, through.message]).toEqual(["claimed", "claimed C2 (not a duplicate of C1: C1 is the mobile app's settings)"]);
  const weak = await k.ok(desktop, "work_claim", { repo: REMOTE, title: "dark sidebar mode" });
  expect(weak.status).toBe("claimed");
  expect(ids(weak)).toContainEqual(["C1", "weak"]);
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

