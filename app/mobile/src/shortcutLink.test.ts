import { describe, expect, it } from "vitest";
import { parseShortcutLink } from "./shortcutLink";

describe("parseShortcutLink", () => {

  it("leaves other links alone, and a damaged one goes nowhere", () => {
    for (const text of ["fleetd://pair?hub=x&code=y", "fleetd://", "https://example.com/chat?machine=m&project=p", "fleetd://chatroom", "fleetd://chat?machine=m1", "fleetd://chat?machine=%E0&project=p"]) {
      expect(parseShortcutLink(text)).toBeNull();
    }
  });
});
