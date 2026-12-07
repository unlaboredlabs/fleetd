import { describe, expect, it } from "vitest";
import type { AutoApproved } from "../../../shared/contracts";
import { fold } from "./approvedLog";

const run = (what: string, at: string, by: AutoApproved["by"] = "yolo"): AutoApproved => ({ at, by, tool: "WebFetch", what });

describe("what ran without asking", () => {

  it("keeps the checker's go and YOLO's run of the same action apart", () => {
    expect(fold([run("Open `b.example`", "2026-10-31T16:30:00.000Z", "checker"), run("Open `b.example`", "2026-10-31T16:29:00.000Z")])).toHaveLength(2);
  });
});
