import { describe, expect, it } from "vitest";
import { SECTIONS, listOf, sectionOf } from "./Sections";
import { PANEL_TABS } from "./tabs";

describe("the panel's one row", () => {
  it("is all the navigation there is: every view lands in one of its tabs, and none has tabs of its own", () => {
    const lands = Object.fromEntries(PANEL_TABS.map((t) => [t.id, sectionOf(t.id).id]));
    expect(lands).toEqual({
      agents: "agents",
      sessions: "agents",
      prs: "shipping",
      train: "shipping",
      checklist: "plan",
      asked: "plan",
      artifacts: "artifacts",
      pinned: "pinned",
      phone: "phone",
      activity: "history",
      decisions: "history",
      skills: "skills",
    });
    // A tab opens on its list; the views after it are a place in that list or a row away, never a second row.
    expect(SECTIONS.map((g) => `${g.id}:${listOf(g.id)}`)).toEqual(["agents:agents", "shipping:prs", "plan:checklist", "artifacts:artifacts", "pinned:pinned", "phone:phone", "history:activity"]);
  });
});
