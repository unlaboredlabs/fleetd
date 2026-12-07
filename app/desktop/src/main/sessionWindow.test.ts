import { describe, expect, it } from "vitest";
import { SessionWindowRequest } from "../shared/ipc";

describe("a session's own window", () => {

  it("takes ids only, never a path or a URL", () => {
    const ok = { machineId: "devbox", projectId: "p1", session: "bs-1" };
    expect(SessionWindowRequest.safeParse(ok).success).toBe(true);
    for (const bad of [{ ...ok, session: "../settings" }, { ...ok, machineId: "https://example.com" }, { ...ok, projectId: "" }, { ...ok, extra: 1 }]) {
      expect(SessionWindowRequest.safeParse(bad).success).toBe(false);
    }
  });
});
