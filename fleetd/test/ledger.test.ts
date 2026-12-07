// The ledger (overturn_tests.rs).
import { expect, test } from "bun:test";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { decisions } from "../src/hub/ledger/decisions.ts";
import { decide } from "../src/hub/ledger/tools.ts";
import { events } from "../src/hub/store/events.ts";
import { key, kit, project } from "./work-kit.ts";

const P1 = { machineId: "lab-a", projectId: "p1" };
const human = { source: "human" as const, by: "human:desk" };
const lead = { source: "lead" as const, by: "lead:lab-a/p1" };

const summaries = (hub: ReturnType<typeof kit>["hub"], type: string) =>
  events(hub)
    .page(0)
    .events.filter((e) => e.type === type)
    .map((e) => e.summary);

test("supersedes the active decision on the same key and scope only", () => {
  const { hub } = kit();
  const d = decisions(hub);
  const d1 = d.record({ key: "db.engine", scope: { kind: "project", projectRef: P1 }, value: "sqlite" }, human);
  const g = d.record({ key: "db.engine", scope: { kind: "global" }, value: "postgres" }, human);
  const d2 = d.record({ key: "db.engine", scope: { kind: "project", projectRef: P1 }, value: "duckdb", why: "analytics" }, lead);
  expect(d2.decisionId).toBe("D3");
  expect(d2.supersedes).toBe("D1");
  expect([d2.source, d2.by, d2.state]).toEqual(["lead", "lead:lab-a/p1", "active"]);
  expect(d.get(d1.decisionId)?.state).toBe("superseded");
  expect(d.get(g.decisionId)?.state).toBe("active");
  expect(summaries(hub, "decision.recorded")).toEqual(["D1 db.engine = sqlite", "D2 db.engine = postgres", "D3 db.engine = duckdb"]);
  // FTS finds it by its words, active only; the chain adds global ones.
  expect(d.search("which engine for analytics?", {}).map((x) => x.decisionId)).toEqual(["D3", "D2"]);
  expect(d.search("engine", { chain: { projectRef: P1 } }).map((x) => x.decisionId).sort()).toEqual(["D2", "D3"]);
  expect(d.search("the and", {})).toEqual([]);
  expect(d.globalValue("db.engine")).toBe("postgres");
  expect(d.cited(P1, "Use D1 and db.engine.")).toEqual([d.get("D1")!, d.get("D2")!, d.get("D3")!]);
});

function setup() {
  const k = kit();
  const r = { machineId: "devbox", projectId: "app" };
  project(k.hub, r);
  const held: [string, Trigger][] = [];
  leadWakes(k.hub).trigger = (p, t) => held.push([p.projectId, t]);
  const person = key("operate", { human: true });
  return { ...k, r, held, person };
}

test("only a person with operate overturns a decision", async () => {
  const { hub, r, held, person, refused, ok } = setup();
  const d = decide(hub, r, "lead:devbox/app", { key: "api.health.path", value: "/healthz", scope: "project" }).decision;
  const revoke = { decisionId: d.decisionId, why: "the probe moved" };
  expect(await refused(key("admin"), "decisions_overturn", revoke)).toBe("forbidden");
  expect(await refused(key("read", { human: true }), "decisions_overturn", revoke)).toBe("forbidden");
  expect(await refused(person, "decisions_overturn", { decisionId: "D99", why: "x" })).toBe("not_found");
  const listed = await ok(person, "decisions_list", { projectRef: r });
  expect(listed.decisions[0].state).toBe("active");
  expect(held).toEqual([]);
});

test("the list is the bot's and needs read on its machine", async () => {
  const { hub, r, person, refused, ok } = setup();
  decide(hub, r, "lead:devbox/app", { key: "api.health.path", value: "/healthz", scope: "project" });
  expect(await refused(key("read", { machines: ["laptop"] }), "decisions_list", { projectRef: r })).toBe("forbidden");
  expect(await refused(person, "decisions_list", { projectRef: { machineId: "devbox", projectId: "nope" } })).toBe("not_found");
  expect((await ok(key("read"), "decisions_list", { projectRef: r })).decisions.length).toBe(1);
});

