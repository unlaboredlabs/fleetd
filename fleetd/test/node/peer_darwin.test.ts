// The node's word on which session a caller runs in, on macOS: its ancestry from proc_pidinfo and its environment
// from sysctl KERN_PROCARGS2, which has no /proc (node/lead/peer.ts). The parser runs everywhere; the calls on a Mac.
import { expect, test } from "bun:test";
import { peerSession } from "../../src/node/lead/peer.ts";

test("a caller several processes down from a session's claude is that session's, by its ancestry", () => {
  const parents = new Map([[40, 30], [30, 20], [20, 10]]);
  expect(peerSession(40, new Map([[10, "s1"]]), (p) => parents.get(p))).toEqual({ kind: "session", session: "s1" });
});
