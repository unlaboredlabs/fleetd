import { describe, expect, it } from "vitest";
import { dropOwner } from "./ProjectsHost";

describe("who handles a drop", () => {
  it("leaves a drop the chat's composer took (its files) to the chat", () => {
    expect(dropOwner({ taken: true, inField: false, hasFiles: true })).toBe("taken");
    expect(dropOwner({ taken: true, inField: true, hasFiles: true })).toBe("taken");
  });

  it("takes a folder or link the chat passed on, so a repo folder dropped on the chat opens Add bot", () => {
    // The composer leaves folders and links undefaultPrevented: inside the chat they are Add project's.
    expect(dropOwner({ taken: false, inField: false, hasFiles: true })).toBe("projects");
    expect(dropOwner({ taken: false, inField: false, hasFiles: false })).toBe("projects");
  });
});
