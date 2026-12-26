// What a sign-in form asks for, when it may be sent and what it sends, shared by the desktop and the phone. Each app
// checks an authenticator secret itself and gives what it found: the phone's engine reads no otpauth:// link as a URL.
import type { SignInField } from "./contracts";

/** A sign-in form that asks only for a one-time code: the step after a password. */
export const codeOnly = (fields: readonly SignInField[]): boolean => fields.length === 1 && fields[0] === "otp";

/** What a sign-in form asks for: a login is the username and password together (so the vault keeps it whole), and the
 * code when the page shows one. */
export const signInAsks = (fields: readonly SignInField[]): SignInField[] =>
  codeOnly(fields) ? ["otp"] : fields.includes("otp") ? ["username", "password", "otp"] : ["username", "password"];

/** What a sign-in form holds as it is typed: the page's fields, and the login's authenticator secret. */
export type SignInDraft = Partial<Record<SignInField | "totp", string>>;

/** Whether a sign-in form may be sent: each asked field typed (the code may be left out when the authenticator secret
 * is there to make it), and a secret, when typed, that makes codes (`secretProblem`: why it won't). */
export const signInReady = (asks: readonly SignInField[], d: SignInDraft, secretProblem: string | undefined): boolean => {
  const secret = (d.totp ?? "").trim() !== "";
  return secretProblem === undefined && asks.every((f) => (d[f] ?? "").trim() !== "" || (f === "otp" && secret));
};

/** What a sign-in form sends: the asked fields and the secret, when typed; and whether to save. A code's form saves
 * nothing but the secret, so it saves exactly when one is given. */
export const signInSend = (asks: readonly SignInField[], d: SignInDraft, save: boolean, code: boolean): { values: SignInDraft; save: boolean } => {
  const secret = (d.totp ?? "").trim();
  return {
    values: { ...Object.fromEntries(asks.map((f) => [f, d[f] ?? ""])), ...(secret === "" ? {} : { totp: secret }) },
    save: code ? secret !== "" : save,
  };
};
