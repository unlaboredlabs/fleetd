// The ledger (overturn_tests.rs).
import { expect, test } from "bun:test";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { decisions } from "../src/hub/ledger/decisions.ts";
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

test("globalValue, cited, and scoped list queries respect active state and project boundaries", () => {
  const { hub, r } = setup();
  const other = { machineId: "devbox", projectId: "other" };
  project(hub, other);
  const led = decisions(hub);
  const actor = { source: "human" as const, by: "Ada" };
  const g1 = led.record({ key: "policy.tz", scope: { kind: "global" }, value: "  UTC  " }, actor);
  const p1 = led.record({ key: "api.health.path", scope: { kind: "project", projectRef: r }, value: "/healthz" }, actor);
  const pOther = led.record({ key: "api.secret.path", scope: { kind: "project", projectRef: other }, value: "/hidden" }, actor);

  expect(led.globalValue("policy.tz")).toBe("UTC");
  expect(led.globalValue("policy.missing")).toBeUndefined();

  // Cited resolves IDs + dotted keys in chain and ignores other projects' decisions.
  const cited = led.cited(r, `Use ${p1.decisionId}, ${pOther.decisionId}, policy.tz, and api.secret.path`);
  expect(cited.map((d) => d.key).sort()).toEqual(["api.health.path", "policy.tz"]);
  // No dotted keys fast path still resolves explicit decision IDs.
  expect(led.cited(r, `See ${g1.decisionId}`).map((d) => d.decisionId)).toEqual([g1.decisionId]);

  // Scoped list queries match exact scope.
  expect(led.list({ scope: { kind: "global" } }).map((d) => d.key)).toEqual(["policy.tz"]);
  expect(led.list({ scope: { kind: "project", projectRef: r } }).map((d) => d.key)).toEqual(["api.health.path"]);
  expect(led.list({ chain: { projectRef: r } }).map((d) => d.key).sort()).toEqual(["api.health.path", "policy.tz"]);
  // Contradictory chain + project scope returns empty.
  expect(led.list({ chain: { projectRef: r }, scope: { kind: "project", projectRef: other } })).toEqual([]);
});

