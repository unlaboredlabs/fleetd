// A sign-in form's words and fields (SignIn.tsx), with no React Native in them.
import type { HubState, SignInField } from "../desktop";
import { totpKeyProblem } from "./vault/totp";

/** What a sign-in form holds as it is typed: the page's fields, and the login's authenticator secret. */
export type SignInDraft = Partial<Record<SignInField | "totp", string>>;

/** A form that asks only for a one-time code: the step after a password. */
export const codeOnly = (fields: readonly SignInField[]): boolean => fields.length === 1 && fields[0] === "otp";

/** What the form asks for: a whole login (so the vault keeps it whole), and the code when the page shows one. */
export const signInAsks = (fields: readonly SignInField[]): SignInField[] =>
  codeOnly(fields) ? ["otp"] : fields.includes("otp") ? ["username", "password", "otp"] : ["username", "password"];

/** The line a filled form folds to. A code's form saves only the authenticator secret. `held`: given, but its page
 * couldn't be typed in then, so fleetd keeps it sealed and its agent, woken, has it filled. */
export const signInOutcome = (fields: readonly SignInField[], saved: boolean, held = false): string =>
  held
    ? codeOnly(fields)
      ? "Code passed to the agent, sealed"
      : "Passed to the agent, sealed"
    : codeOnly(fields)
      ? saved
        ? "Code filled in, secret saved to Vault"
        : "Code filled in"
      : saved
        ? "Filled in, saved to Vault"
        : "Filled in";

/** A sign-in form the workspace refused before anything reached the page: what happened, and what became of it. */
export const SIGN_IN_NOT_TAKEN = "Not filled in: the workspace couldn't pass this on, so nothing was typed and nothing was kept. Try again, or dismiss it and the agent is told.";

const HALF_TYPED = new WeakMap<object, Map<string, string>>();

/** What was typed on a secret's card and not sent yet, by its request: it outlives the card, which goes as the chat is
 * left or scrolled far from it. In memory alone, and gone with the paired workspace's session. */
export const halfTyped = (session: object): Map<string, string> => {
  const kept = HALF_TYPED.get(session) ?? new Map<string, string>();
  HALF_TYPED.set(session, kept);
  return kept;
};

/** The line a withdrawn form folds to: ended by a person (a secret is skipped), else closed once nobody needed it. */
export const withdrawnOutcome = (state: string, by: string | undefined, ended = "Dismissed"): string | undefined =>
  state !== "withdrawn" ? undefined : by?.startsWith("human:") === true ? ended : "Not needed any more";

/** Whether a secret can be skipped: a workspace from before `secret_skip` takes a dismissal of a sign-in's form alone. */
export const skipShown = (hub: HubState): boolean => hub.phase === "live" && hub.features?.includes("secret_skip") === true;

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
