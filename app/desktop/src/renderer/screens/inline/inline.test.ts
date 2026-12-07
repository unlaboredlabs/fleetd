import { describe, expect, it } from "vitest";
import data from "../../../../fixtures/inline/items.json";
import type { ChatItem, CommandApprovalItem, Machine, SecretRequestItem } from "../../../shared/contracts";
import { needsConfirm, secretEnvLines, secretOutcome, secretTarget, secretTitle, shellLine, authenticatorProblem, signInReady, signInSend } from "./request";

const items = data.items as unknown as ChatItem[];
const secret = (id: string): SecretRequestItem => {
  const it = items.find((x) => x.requestId === id);
  if (it?.kind !== "secret_request") throw new Error(`no secret ${id}`);
  return it;
};
const approval = (id: string): CommandApprovalItem => {
  const it = items.find((x) => x.requestId === id);
  if (it?.kind !== "command_approval") throw new Error(`no approval ${id}`);
  return it;
};
const key = "a".repeat(43) + "=";
const devbox = (m: Partial<Machine>): Record<string, Machine> => ({
  devbox: { machineId: "devbox", name: "devbox", status: "online", lastSeenAt: "", nodeVersion: "1", tags: [], ...m },
});

describe("a secret request", () => {
  it("says where the value lands and seals to that machine's key", () => {
    expect(secretTarget(devbox({ boxPubKey: key }), secret("Q1"))).toEqual({
      ok: true,
      machine: "devbox",
      boxPubKey: key,
      where: "as STRIPE_SECRET_KEY in /srv/storefront/.env on devbox",
    });
    expect(secretTarget(devbox({ boxPubKey: key }), secret("Q2"))).toMatchObject({ where: "to /srv/storefront/.cdn-token on devbox" });
  });

  it("afterwards folds to saved or not needed, and never the value or its fingerprint", () => {
    expect(secretOutcome(secret("Q1"))).toBeUndefined();
    expect(secretOutcome(secret("Q2"))).toEqual({ tone: "success", text: "Secret saved" });
    expect(secretOutcome(secret("Q3"))?.text).toBe("Request withdrawn");
    // The folded row names it in the lead's words, not by its key.
    expect(secretTitle(secret("Q2"))).toBe("The deploy token for the CDN");
  });
});

describe("a command approval", () => {
  it("shows the exact command, quoting only what needs it, and the secrets it gets by name", () => {
    expect(shellLine(["git", "commit", "-m", "it's done"])).toBe(`git commit -m 'it'\\''s done'`);
    const gated = (id: string) => {
      const g = approval(id).gated;
      if (g === undefined) throw new Error(`${id} runs no command`);
      return g;
    };
    expect(shellLine(gated("Q4").argv)).toBe("pnpm run migrate --env staging");
    expect(secretEnvLines(gated("Q4"))).toEqual(["`DATABASE_URL` gets the secret `staging.db_url`"]);
    expect(secretEnvLines(gated("Q5"))).toEqual([]);
  });

  it("asks once more only for a command that can't be undone", () => {
    expect(["Q4", "Q5", "Q6", "Q7", "Q8", "Q10"].filter((id) => needsConfirm(approval(id)))).toEqual(["Q4", "Q7"]);
  });
});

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
