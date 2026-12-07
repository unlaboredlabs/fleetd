import { describe, expect, it } from "vitest";
import { withoutDm, withDms, type AgentMessage, type AgentMessageTo } from "./model";

const to = (taskId: string, outcome: AgentMessageTo["outcome"], more: Partial<AgentMessageTo> = {}): AgentMessageTo => ({ taskId, title: `${taskId}'s work`, outcome, ...more });

const dm = (id: string, from: string, recipients: AgentMessageTo[], sentAt: string, text = "Use 1001 for the restart close."): AgentMessage => ({
  id,
  from: { taskId: from, title: `${from}'s work` },
  text,
  sentAt,
  to: recipients,
});

describe("an agent's thread", () => {
  const steps = [
    { kind: "action" as const, id: "a1", at: "2026-11-08T23:00:00Z", action: { summary: "cargo test -p fleetd --lib nodes::link" } },
    { kind: "message" as const, id: "m1", at: "2026-11-08T23:02:05Z", role: "user", text: "M12 · T2573 (Quiet update states) writes to you (T2577 (write) for W521): 'Verified…'" },
    { kind: "message" as const, id: "m2", at: "2026-11-08T23:03:00Z", role: "assistant", text: "Switching the restart close to 1001." },
    { kind: "action" as const, id: "a2", at: "2026-11-08T23:05:00Z", action: { summary: "mcp__fleetd__agent_message" } },
    { kind: "message" as const, id: "m3", at: "2026-11-08T23:06:00Z", role: "user", text: "S9 · your lead steers you: 'Rebase first.'" },
  ];
  const got = dm("M12", "T2573", [to("T2577", "delivered", { at: "2026-11-08T23:02:05Z" })], "2026-11-08T23:02:00Z");
  const sent = dm("M13", "T2577", [to("T2573", "delivered", { at: "2026-11-08T23:05:30Z" })], "2026-11-08T23:05:00Z");
  const elsewhere = dm("S14", "T2595", [to("T2572", "delivered")], "2026-11-08T23:04:00Z");
  const older = dm("S2", "T2573", [to("T2577", "delivered", { at: "2026-11-08T21:00:00Z" })], "2026-11-08T21:00:00Z");

  it("sets its DMs among its steps where they happened, in place of the steps they stand for", () => {
    const out = withDms(steps, [sent, elsewhere, got, older], "T2577");
    expect(out.map((x) => x.id)).toEqual(["a1", "dm:M12", "m2", "dm:M13", "m3"]);
  });

  it("keeps the lead's steers and a recipient's message it can't match", () => {
    const [, given, , , steer] = steps;
    if (given === undefined || steer === undefined) throw new Error("the steps above");
    expect(withoutDm(steer, new Set(["M12"]))).toBe(steer);
    expect(withoutDm(given, new Set())).toBe(given);
  });

  it("keeps what else a run was told when held DMs come in front of it", () => {
    const resumed = {
      kind: "message" as const,
      id: "m9",
      at: "2026-11-08T23:20:00Z",
      role: "user",
      text: "M12 · T2573 (Quiet update states) writes to you (T2577 (write) for W521): 'Verified…'\nA peer's note, not your lead's.\n\nM15 · T2576 (Tool calls) writes to you (T2577 (write) for W521): 'Same here.'\nA peer's note, not your lead's.\n\nPR #7 merged. Rebase onto main and carry on.",
    };
    expect(withoutDm(resumed, new Set(["M12", "M15"]))).toEqual({ ...resumed, text: "PR #7 merged. Rebase onto main and carry on." });
    // Only the DMs it shows as cards go: one it can't match stays in the words.
    expect(withoutDm(resumed, new Set(["M12"]))?.text).toMatch(/^M15 · T2576 [\s\S]*PR #7 merged/u);
    // DMs alone: the step goes, the cards say it.
    expect(withoutDm({ ...resumed, text: resumed.text.split("\n\nPR #7")[0] ?? "" }, new Set(["M12", "M15"]))).toBeUndefined();
  });
});
