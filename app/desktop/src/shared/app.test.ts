import { describe, expect, it } from "vitest";
import { parseDeepLink } from "./app";

describe("parseDeepLink", () => {
  it("ignores other links and anything that isn't a plain hub address and code", () => {
    for (const link of [
      "fleetd://pair?hub=http%3A%2F%2Fh",
      "fleetd://other?hub=http%3A%2F%2Fh&code=ABCD-2345",
      "https://pair?hub=http%3A%2F%2Fh&code=ABCD-2345",
      "fleetd://pair?hub=javascript%3Aalert(1)&code=ABCD-2345",
      "fleetd://pair?hub=http%3A%2F%2Fu%3Ap%40h&code=ABCD-2345",
      "fleetd://pair?hub=http%3A%2F%2Fh&code=%3Cscript%3E",
      "not a url",
    ]) {
      expect(parseDeepLink(link)).toBeNull();
    }
  });
});
