import { describe, expect, it } from "vitest";
import type { SecretRequestItem, SignInField, SignInForm } from "../../../shared/contracts";
import { signInReady, signInSend, type SignInDraft } from "../../../shared/signInForm";
import { approvalOutcome, authenticatorProblem, failureLine, secretOutcome } from "./request";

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
    const ready = (asks: SignInField[], d: SignInDraft) => signInReady(asks, d, authenticatorProblem(d.totp ?? ""));
    expect(ready(["otp"], {})).toBe(false);
    expect(ready(["otp"], { totp: KEY })).toBe(true);
    expect(ready(["otp"], { totp: "JBSW" })).toBe(false);
    expect(ready(["username", "password"], { username: "a", totp: KEY })).toBe(false);
    expect(ready(["username", "password"], { username: "a", password: "b", totp: KEY })).toBe(true);
    expect(signInSend(["otp"], { otp: "123456" }, true, true)).toEqual({ values: { otp: "123456" }, save: false });
    expect(signInSend(["otp"], { totp: ` ${KEY} ` }, false, true)).toEqual({ values: { otp: "", totp: KEY }, save: true });
    expect(signInSend(["username", "password"], { username: "a", password: "b", totp: KEY }, false, false)).toEqual({ values: { username: "a", password: "b", totp: KEY }, save: false });
  });
  it("says a code kept for the agent went to the agent, and never sends the person to the chat with one", () => {
    const item = (signIn: SignInForm): SecretRequestItem => ({
      requestId: "Q1",
      name: "browser.sign_in",
      text: "Code for Shop (shop.example): the release",
      sink: "fill:devbox:B1",
      state: "stored",
      secureInput: { label: "Code for Shop", site: { domain: "shop.example", name: "Shop" }, target: "#code", sessionId: "B1", why: "the release", signIn },
    });
    expect(secretOutcome(item({ fields: ["otp"] }))?.text).toBe("Code filled in");
    expect(secretOutcome(item({ fields: ["otp"], held: "the page shows no field for the one-time code" }))).toEqual({ tone: "success", text: "Code passed to the agent, sealed" });
    expect(secretOutcome(item({ fields: ["username", "password"], held: "the page left shop.example" }))?.text).toBe("Passed to the agent, sealed");
    // What is left of a refusal: plain about what happened and what became of what was typed.
    const refused = failureLine("fill", { code: "invalid" }, "devbox");
    expect(refused).toEqual({ text: "Not filled in: the workspace couldn't pass this on, so nothing was typed and nothing was kept. Try again, or dismiss it and the agent is told.", retry: true });
    expect(refused.text).not.toContain("chat");
  });
});

describe("an approval the workspace closed", () => {
  it("says it expired, never that the person said no", () => {
    const item = { requestId: "Q1", machineId: "devbox", state: "denied" };
    expect(approvalOutcome({ ...item, by: "hub" })?.text).toBe("Expired");
    expect(approvalOutcome({ ...item, by: "human:Ada" })?.text).toBe("Denied, nothing ran");
  });
});

describe("an approval on a workspace of several people", () => {
  const ada = { personId: "P2", name: "Ada" };
  const item = { requestId: "Q1", machineId: "devbox", by: "human:Ada's laptop", byPerson: ada };
  it("says who said yes or no, by name", () => {
    expect(approvalOutcome({ ...item, state: "denied" })?.text).toBe("Denied by Ada");
    expect(approvalOutcome({ ...item, state: "approved" })?.text).toBe("Approved by Ada, running…");
    expect(approvalOutcome({ ...item, state: "ran", exitCode: 0 })?.text).toBe("Approved by Ada and ran");
    expect(approvalOutcome({ ...item, state: "failed" })?.text).toBe("Approved by Ada, didn't run");
    const permission = { threadId: "t", requestId: "p", toolName: "mcp__mail__send", summary: "Sends a mail", preview: { server: "mail", tool: "send", action: "send", title: "Sends a mail", input: "{}" } } as const;
    expect(approvalOutcome({ ...item, permission, state: "approved" })?.text).toBe("Approved by Ada: a send");
    expect(approvalOutcome({ ...item, permission, state: "denied" })?.text).toBe("Denied by Ada: a send");
    const site = { threadId: "t", requestId: "p", toolName: "WebFetch", summary: "Opens a site", site: "shop.example" } as const;
    expect(approvalOutcome({ ...item, permission: site, state: "approved" })?.text).toBe("Allowed by Ada");
    expect(approvalOutcome({ ...item, permission: site, state: "denied" })?.text).toBe("Denied by Ada");
  });
});
