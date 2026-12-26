import { expect, test } from "bun:test";
import { Auth } from "../src/hub/auth/index.ts";
import { Unauthorized } from "../src/hub/auth/nodes.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { insertKey } from "./helpers.ts";

const at = (ms: number) => ({ now: () => ms });

test("a person's role caps their device's grants, and an empty name reads Owner", () => {
  const db = HubDb.memory();
  const auth = new Auth(db, at(1_792_000_000_000));
  const key = insertKey(db, [{ role: "admin", machines: "*" }], "phone");
  db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_a', ' \u0007 ', 'member', 1)");
  db.conn.run("UPDATE agent_keys SET person_id = 'p_a', kind = 'human'");
  const member = auth.verify(key);
  expect(member.grants).toEqual([{ role: "operate", machines: "*" }]);
  expect(member.person).toEqual({ personId: "p_a", name: "Owner" });
  db.conn.run("UPDATE people SET role = 'admin', name = 'Ada'");
  expect(auth.verify(key).grants).toEqual([{ role: "admin", machines: "*" }]);
  db.conn.run("UPDATE people SET role = 'nonsense'");
  expect(auth.verify(key).grants).toEqual([{ role: "operate", machines: "*" }]);
});

test("enroll codes: one open per machine, burned once, and each refusal says how to get on", () => {
  let now = 1_792_000_000_000;
  const db = HubDb.memory();
  const auth = new Auth(db, { now: () => now });
  const nodes = auth.nodes;
  const first = nodes.createEnrollToken("devbox", "test");
  expect(first.token).toMatch(/^fle_[a-z2-7]{52}$/);
  const second = nodes.createEnrollToken("devbox", "test");
  expect(nodes.openEnrollTokens().map((c) => c.machineId)).toEqual(["devbox"]);
  const refusal = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      return (error as Unauthorized).reason();
    }
    return "accepted";
  };
  expect(refusal(() => nodes.enrollNode(first.token, "devbox", "k1"))).toBe(
    "this code is unknown: a newer one replaced it or it was taken back. Fix: fleetd pair --worker devbox on the workspace's machine",
  );
  expect(refusal(() => nodes.enrollNode(second.token, "laptop", "k1"))).toBe(
    "this code is for machine devbox, not laptop. Fix: join as devbox (--machine-id devbox)",
  );
  expect(refusal(() => nodes.enrollNode(second.token, "devbox", "k1", "fp"))).toBe("accepted");
  expect(nodes.nodePubKey("devbox")).toBe("k1");
  expect(nodes.nodeFingerprint("devbox")).toBe("fp");
  // The same key under a second id, or a second computer under this id, is refused.
  const other = nodes.createEnrollToken("laptop", "test");
  expect(refusal(() => nodes.enrollNode(other.token, "laptop", "k1"))).toBe(
    "enrolled as devbox. Fix: fleetd pair --worker devbox and run its line, or fleetd machine remove devbox first",
  );
  const again = nodes.createEnrollToken("devbox", "test");
  expect(refusal(() => nodes.enrollNode(again.token, "devbox", "k2", "fp2"))).toBe(
    "devbox is another computer's machine id. Fix: use an id of its own, or fleetd machine remove devbox first",
  );
  now += 16 * 60_000;
  expect(refusal(() => nodes.enrollNode(again.token, "devbox", "k1"))).toBe(
    "this code expired. Fix: on the workspace's machine, run fleetd pair --worker devbox for a new code",
  );
  expect(nodes.revokeNode("devbox")).toBe(true);
  expect(nodes.nodePubKey("devbox")).toBeUndefined();
});


test("a machine joins again under its own name with its own key or a code that names it", () => {
  const db = HubDb.memory();
  const nodes = new Auth(db, at(1_792_000_000_000)).nodes;
  const any = () => nodes.createEnrollToken(undefined, "test").token;
  expect(nodes.enrollNode(any(), "devbox", "k1", "fp")).toBe("devbox");
  // Its own key joins again as itself, whatever name it asks for.
  expect(nodes.enrollNode(any(), "devbox", "k1", "fp")).toBe("devbox");
  expect(nodes.enrollNode(any(), "renamed", "k1", "fp")).toBe("devbox");
  // With a code that names no machine, another key joins as a machine of its own, whatever computer it says it is.
  expect(nodes.enrollNode(any(), "devbox", "k2", "fp")).toBe("devbox-2");
  expect(nodes.enrollNode(any(), "devbox", "k3", "fp3")).toBe("devbox-3");
  expect(nodes.enrollNode(any(), "devbox", "k4")).toBe("devbox-4");
  expect(nodes.nodePubKey("devbox")).toBe("k1");
  expect(nodes.nodeFingerprint("devbox")).toBe("fp");
  // A code that names the machine enrolls the computer's new key as it.
  expect(nodes.enrollNode(nodes.createEnrollToken("devbox", "test").token, "devbox", "k5", "fp")).toBe("devbox");
  expect(nodes.nodePubKey("devbox")).toBe("k5");
  expect(nodes.enrollNode(any(), "laptop", "k5", "fp")).toBe("devbox");
});
