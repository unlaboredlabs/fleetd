// A sign-in form's words and fields (SignIn.tsx), with no React Native in them.
import { codeOnly, type HubState, type SignInField } from "../desktop";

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
