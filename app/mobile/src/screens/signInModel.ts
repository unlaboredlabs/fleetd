// A sign-in form's words and fields (SignIn.tsx), with no React Native in them.
import type { SignInField } from "../desktop";
import { totpKeyProblem } from "./vault/totp";

/** What a sign-in form holds as it is typed: the page's fields, and the login's authenticator secret. */
export type SignInDraft = Partial<Record<SignInField | "totp", string>>;

/** A form that asks only for a one-time code: the step after a password. */
export const codeOnly = (fields: readonly SignInField[]): boolean => fields.length === 1 && fields[0] === "otp";

/** What the form asks for: a whole login (so the vault keeps it whole), and the code when the page shows one. */
export const signInAsks = (fields: readonly SignInField[]): SignInField[] =>
  codeOnly(fields) ? ["otp"] : fields.includes("otp") ? ["username", "password", "otp"] : ["username", "password"];

/** The line a filled form folds to. A code's form saves only the authenticator secret. */
export const signInOutcome = (fields: readonly SignInField[], saved: boolean): string =>
  codeOnly(fields) ? (saved ? "Code filled in, secret saved to Vault" : "Code filled in") : saved ? "Filled in, saved to Vault" : "Filled in";

/** The line a withdrawn form folds to: dismissed by a person, else closed once nobody needed it. */
export const withdrawnOutcome = (state: string, by: string | undefined): string | undefined =>
  state !== "withdrawn" ? undefined : by?.startsWith("human:") === true ? "Dismissed" : "Not needed any more";

/** Whether a sign-in form may be sent: each asked field typed (the code may be left out when the authenticator secret
 * is there to make it), and a secret, when typed, that makes codes. */
export const signInReady = (asks: readonly SignInField[], d: SignInDraft): boolean => {
  const secret = (d.totp ?? "").trim() !== "";
  return totpKeyProblem(d.totp ?? "") === undefined && asks.every((f) => (d[f] ?? "").trim() !== "" || (f === "otp" && secret));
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
