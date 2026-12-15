import { describe, expect, it } from "vitest";
import { actionLine, type SessionAction } from "./model";
import { stepOf, type HubAction } from "./hub";
const act = (seq: number, tool: string, args: unknown, more: Partial<HubAction> = {}): HubAction => ({ seq, offsetMs: seq * 1000, tool, args, ok: true, ...more });

describe("fleetd's own steps", () => {
  it("says a login was filled from 1Password for the page's site, and never names the reference", () => {
    const step = stepOf(act(3, "fill_credential", { ref: "op://Team/Staging shop/password", target: "#password" }, { url: "https://staging.shop.example.com/account/sign-in" }));
    const line = actionLine(step as SessionAction);
    expect(line).toMatchObject({ words: "Signed in to staging.shop.example.com from the vault", login: true });
    expect(JSON.stringify(line)).not.toContain("op://");
    expect(JSON.stringify(step)).not.toContain("op://");
  });
});
