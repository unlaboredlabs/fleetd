import { describe, expect, it } from "vitest";
import { authenticatorProblem, signInReady, signInSend } from "./request";

describe("sign-in forms", () => {
  it("checks an authenticator secret as the workspace does: a site's base32 key or a QR code's otpauth://totp/ link", () => {
    expect(authenticatorProblem("")).toBeUndefined();
    expect(authenticatorProblem("jbsw y3dp ehpk 3pxp")).toBeUndefined();
    expect(authenticatorProblem("otpauth://totp/Shop:ada?secret=JBSWY3DPEHPK3PXP&issuer=Shop&digits=8&period=60&algorithm=SHA256")).toBeUndefined();
    expect(authenticatorProblem("JBSWY3DPEHPK3PX")).toContain("too short");
    expect(authenticatorProblem("JBSWY3DPEHPK3PX1")).toContain("letters A to Z and digits 2 to 7");
    expect(authenticatorProblem("otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP&counter=1")).toContain("counted codes");
    expect(authenticatorProblem("otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&algorithm=MD5")).toContain("algorithm");
    expect(authenticatorProblem("otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=4")).toContain("length or period");
  });
  it("lets a secret stand in for a code, never a password, and saves a code's form only for its secret", () => {
    const KEY = "JBSWY3DPEHPK3PXP";
    expect(signInReady(["otp"], {})).toBe(false);
    expect(signInReady(["otp"], { totp: KEY })).toBe(true);
    expect(signInReady(["otp"], { totp: "JBSW" })).toBe(false);
    expect(signInReady(["username", "password"], { username: "a", totp: KEY })).toBe(false);
    expect(signInReady(["username", "password"], { username: "a", password: "b", totp: KEY })).toBe(true);
    expect(signInSend(["otp"], { otp: "123456" }, true, true)).toEqual({ values: { otp: "123456" }, save: false });
    expect(signInSend(["otp"], { totp: ` ${KEY} ` }, false, true)).toEqual({ values: { otp: "", totp: KEY }, save: true });
    expect(signInSend(["username", "password"], { username: "a", password: "b", totp: KEY }, false, false)).toEqual({ values: { username: "a", password: "b", totp: KEY }, save: false });
  });
});
