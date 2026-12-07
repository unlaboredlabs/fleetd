import { describe, expect, it } from "vitest";
import { findInput, type Chip } from "./model";

const who = { people: [{ personId: "p_adaadaad", name: "Ada Okafor" }, { personId: "p_benbenbe", name: "Ben" }], me: "p_benbenbe" };
const projectRef = { machineId: "devbox", projectId: "storefront" };

describe("the search field's filters", () => {

  it("turns words and chips into chat_find's input, a day in local time", () => {
    const chips: Chip[] = [{ kind: "from", who: "me" }, { kind: "has", has: "link" }, { kind: "on", day: "2026-10-14" }];
    expect(findInput(projectRef, "  staging pass ", chips, who.me)).toEqual({
      projectRef,
      words: "staging pass",
      personId: "p_benbenbe",
      has: ["link"],
      since: new Date(2026, 9, 14).toISOString(),
      until: new Date(2026, 9, 15).toISOString(),
    });
    expect(findInput(projectRef, "", [{ kind: "from", who: "lead" }, { kind: "after", day: "2026-10-01" }], undefined)).toEqual({
      projectRef,
      author: "lead",
      since: new Date(2026, 9, 2).toISOString(),
    });
  });
});
