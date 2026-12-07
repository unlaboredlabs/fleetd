import { describe, expect, it } from "vitest";
import { signInReady, signInSend } from "./signInModel";

describe("a sign-in form", () => {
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
