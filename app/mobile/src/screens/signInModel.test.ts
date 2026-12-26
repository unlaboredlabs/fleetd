import { describe, expect, it } from "vitest";
import { loginPicker, signInAsks, signInReady, signInSend, type SignInDraft, type SignInField, type SignInPicker } from "../desktop";
import { halfTyped, SIGN_IN_NOT_TAKEN, signInOutcome, skipShown, withdrawnOutcome } from "./signInModel";
import { totpKeyProblem } from "./vault/totp";

describe("a sign-in form", () => {
  it("only asks for a code with its selector, including on the later page", () => {
    expect(signInAsks(["password"])).toEqual(["username", "password"]);
    expect(signInAsks(["username", "password", "otp"])).toEqual(["username", "password", "otp"]);
    expect(signInAsks(["otp"])).toEqual(["otp"]);
  });

  it("continues the search after connecting and waits for a requested code not in the imported login", async () => {
    let connected = false;
    const steps: (SignInPicker | undefined)[] = [];
    const item = { kind: "login", title: "Shop", sites: ["shop.example"], vault: "Fleet", ref: "op://Fleet/Shop" };
    const actions = loginPicker({
      domain: "shop.example",
      asksCode: true,
      call: (tool) => {
        const output = tool === "onepassword_get" ? (connected ? { token: {} } : {}) : tool === "vault_import_search" ? { items: [item] }
          : { items: [{ itemId: "V1", kind: "login", label: "Shop", meta: { fields: ["password"] } }] };
        return Promise.resolve({ ok: true, output } as never);
      },
      connect: (value) => Promise.resolve(connected = value === "ops_devbox"),
      update: (next) => steps.push(next),
      submit: () => { throw new Error("submitted without the code"); },
    });
    await actions.search();
    expect(steps.at(-1)).toEqual({ step: "connect" });
    await actions.connect("ops_devbox");
    expect(steps.at(-1)).toEqual({ step: "choose", items: [item] });
    await actions.pick(item.ref);
    expect(steps.at(-1)).toEqual({ step: "code", itemId: "V1", title: "Shop" });
  });

  it("lets an authenticator secret stand in for a code, never a password, and saves a code's form only for its secret", () => {
    const KEY = "JBSWY3DPEHPK3PXP";
    const ready = (asks: SignInField[], d: SignInDraft) => signInReady(asks, d, totpKeyProblem(d.totp ?? ""));
    expect(ready(["otp"], {})).toBe(false);
    expect(ready(["otp"], { totp: KEY })).toBe(true);
    expect(ready(["otp"], { totp: "JBSW" })).toBe(false);
    expect(ready(["otp"], { totp: `otpauth://totp/Shop:ada?secret=${KEY}&digits=8&period=60` })).toBe(true);
    expect(ready(["username", "password"], { username: "a", totp: KEY })).toBe(false);
    expect(signInSend(["otp"], { otp: "123456" }, true, true)).toEqual({ values: { otp: "123456" }, save: false });
    expect(signInSend(["otp"], { totp: ` ${KEY} ` }, false, true)).toEqual({ values: { otp: "", totp: KEY }, save: true });
    expect(signInSend(["username", "password"], { username: "a", password: "b", totp: KEY }, false, false)).toEqual({ values: { username: "a", password: "b", totp: KEY }, save: false });
  });

  it("offers Skip on a secret only where the workspace takes it, and says who ended a request", () => {
    const live = { phase: "live", hub: "devbox:4710", protocol: 1 } as const;
    expect([skipShown({ ...live, features: ["secret_skip"] }), skipShown({ ...live, features: ["vault"] }), skipShown(live)]).toEqual([true, false, false]);
    expect(withdrawnOutcome("withdrawn", "human:ada", "Skipped")).toBe("Skipped");
    expect(withdrawnOutcome("withdrawn", "human:ada")).toBe("Dismissed");
    expect(withdrawnOutcome("withdrawn", "hub", "Skipped")).toBe("Not needed any more");
    expect(withdrawnOutcome("open", undefined, "Skipped")).toBeUndefined();
  });

  it("says a code kept for the agent went to the agent, and never sends the person to the chat with one", () => {
    expect(signInOutcome(["otp"], false)).toBe("Code filled in");
    expect(signInOutcome(["otp"], false, true)).toBe("Code passed to the agent, sealed");
    expect(signInOutcome(["username", "password"], true, true)).toBe("Passed to the agent, sealed");
    expect(SIGN_IN_NOT_TAKEN).toContain("nothing was typed and nothing was kept");
    expect(SIGN_IN_NOT_TAKEN).not.toContain("chat");
  });
});

it("keeps a half-typed secret for its own workspace alone", () => {
  const [home, other] = [{}, {}];
  halfTyped(home).set("Q5", "made-up");
  expect(halfTyped(home).get("Q5")).toBe("made-up");
  expect(halfTyped(other).get("Q5")).toBeUndefined();
});
