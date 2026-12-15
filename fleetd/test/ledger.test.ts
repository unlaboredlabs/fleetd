// The ledger (overturn_tests.rs).
import { expect, test } from "bun:test";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { decide } from "../src/hub/ledger/tools.ts";
import { key, kit, project } from "./work-kit.ts";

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

