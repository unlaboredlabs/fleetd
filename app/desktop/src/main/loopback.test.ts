import { describe, expect, it } from "vitest";
import { landing } from "./loopback";

describe("a loopback sign-in", () => {
  it("escapes what it shows on the landing page", () => {
    expect(landing("Not connected", "<script>x</script>")).not.toContain("<script>");
  });
});
