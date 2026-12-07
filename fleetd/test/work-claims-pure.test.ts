import { expect, test } from "bun:test";
import { decide } from "../src/hub/work/claim_rules.ts";

const agent = { keyId: "k_agent", name: "writer", kind: "agent", grants: [{ role: "operate", machines: "*" }] } as never;
const human = { keyId: "k_me", name: "Sam's laptop", kind: "human", grants: [{ role: "admin", machines: "*" }] } as never;
const item = { id: "T12", kind: "task", projectRef: { machineId: "devbox", projectId: "shop" }, title: "dark mode toggle", state: "active" } as never;

test("taken work refuses an agent, and only a person goes ahead anyway", () => {
  const found = [{ item, strength: "exact", why: "same branch" }] as never;
  const refused = decide(agent, false, { title: "dark mode" } as never, found);
  expect("refused" in refused && refused.refused.status).toBe("taken");
  const anyway = decide(human, true, { title: "dark mode", anyway: true } as never, found);
  expect(anyway).toEqual({ note: "anyway, though T12 holds it: same branch" });
  expect(decide(agent, false, { title: "other" } as never, [])).toEqual({});
});
