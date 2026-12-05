import { describe, expect, it } from "vitest";
import { codeOnly, signInAsks, signInOutcome, signInReady, signInSend, withdrawnOutcome } from "./signInModel";

describe("a sign-in form", () => {
  it("asks for a whole login, or the code alone", () => {
    expect(signInAsks(["password"])).toEqual(["username", "password"]);
    expect(signInAsks(["username", "otp"])).toEqual(["username", "password", "otp"]);
    expect(signInAsks(["otp"])).toEqual(["otp"]);
    expect(codeOnly(["otp"])).toBe(true);
    expect(codeOnly(["password", "otp"])).toBe(false);
  });
  it("folds to what was filled, and whether it went in the vault", () => {
    expect(signInOutcome(["username", "password"], true)).toBe("Filled in, saved to Vault");
    expect(signInOutcome(["username", "password"], false)).toBe("Filled in");
    expect(signInOutcome(["otp"], false)).toBe("Code filled in");
    expect(signInOutcome(["otp"], true)).toBe("Code filled in, secret saved to Vault");
  });
  it("folds, withdrawn, to Dismissed by a person, else to not needed any more", () => {
    expect(withdrawnOutcome("withdrawn", "human:ada-phone")).toBe("Dismissed");
    expect(withdrawnOutcome("withdrawn", "hub")).toBe("Not needed any more");
    expect(withdrawnOutcome("open", undefined)).toBeUndefined();
  });
  it("lets an authenticator secret stand in for a code, never a password, and saves a code's form only for its secret", () => {
    const KEY = "JBSWY3DPEHPK3PXP";
    expect(signInReady(["otp"], {})).toBe(false);
    expect(signInReady(["otp"], { totp: KEY })).toBe(true);
    expect(signInReady(["otp"], { totp: "JBSW" })).toBe(false);
    expect(signInReady(["otp"], { totp: `otpauth://totp/Shop:ada?secret=${KEY}&digits=8&period=60` })).toBe(true);
    expect(signInReady(["username", "password"], { username: "a", totp: KEY })).toBe(false);
    expect(signInSend(["otp"], { otp: "123456" }, true, true)).toEqual({ values: { otp: "123456" }, save: false });
    expect(signInSend(["otp"], { totp: ` ${KEY} ` }, false, true)).toEqual({ values: { otp: "", totp: KEY }, save: true });
    expect(signInSend(["username", "password"], { username: "a", password: "b", totp: KEY }, false, false)).toEqual({ values: { username: "a", password: "b", totp: KEY }, save: false });
  });
});
