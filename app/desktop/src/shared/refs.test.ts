import { describe, expect, it } from "vitest";
import { splitRefs } from "./refs";

const ids = (text: string): string[] => splitRefs(text).flatMap((r) => (typeof r === "string" ? [] : [r.id]));

describe("splitRefs", () => {
  it("finds agents and orders in prose, with the words between them", () => {
    expect(splitRefs("T5945 finished (W890), see T12's PR.")).toEqual([
      { id: "T5945", kind: "agent", opens: true },
      " finished (",
      { id: "W890", kind: "order", opens: false },
      "), see ",
      { id: "T12", kind: "agent", opens: false },
      "'s PR.",
    ]);
  });

  it("skips what only looks like one", () => {
    // Branches, paths, hashes, versions, longer words, everyday one-digit names and the X11 display server.
    expect(ids("fleetd/T5957-the-apps a/W3 #T4 T12-x W3C v1.T2 T12.ts T0 an M1 Mac, Q4, S3, R2 and X11")).toEqual([]);
  });
});
