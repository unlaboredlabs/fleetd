// The one line an answered request folds to, and a secret's name. Apart from the rest of what a request's card says
// (request.ts): the chat's and the sidebar's own lines read only this, and the web's first chat waits for no more.
import type { CommandApprovalItem, SecretRequestItem } from "../../../shared/contracts";
import { codeOnly } from "../../../shared/signInForm";
import { shortElapsed } from "../chat/format";
import { previewOutcome } from "./toolPreview";

export type Outcome = { readonly tone: "quiet" | "success" | "danger" | "warning"; readonly text: string };

/** A state from a newer hub: no raw word, just what to do. */
const NEWER: Outcome = { tone: "quiet", text: "Changed in a newer fleetd. Update the app to see it." };

/** From the approval to the result, when the hub recorded both. */
const took = (item: CommandApprovalItem): string | undefined => {
  const from = item.answeredAt === undefined ? Number.NaN : Date.parse(item.answeredAt);
  const to = item.finishedAt === undefined ? Number.NaN : Date.parse(item.finishedAt);
  return Number.isNaN(from) || Number.isNaN(to) || to < from ? undefined : shortElapsed(to - from);
};

/** The one line an answered approval folds to, or undefined while it waits for Approve / Deny. */
export const approvalOutcome = (item: CommandApprovalItem): Outcome | undefined => {
  // Closed by the workspace: what asked had stopped, and no person said no.
  if (item.state === "denied" && item.by === "hub") return { tone: "quiet", text: "Expired" };
  if (item.permission?.preview !== undefined) return previewOutcome(item.permission.preview, item);
  // A first visit folds to the site it was about: "Allowed duckduckgo.com".
  // On a workspace of several, who said so: "Approved by Ada".
  const who = item.byPerson === undefined ? "" : ` by ${item.byPerson.name}`;
  if (item.permission?.site !== undefined && item.permission.checker?.verdict !== "block") {
    if (item.state === "approved" || item.state === "ran") return { tone: "quiet", text: `Allowed${who}` };
    if (item.state === "denied") return { tone: "quiet", text: who === "" ? "Not allowed" : `Denied${who}` };
  }
  const time = took(item);
  switch (item.state) {
    case "open":
      return undefined;
    case "approved":
      // A session's tool prompt runs in the session, which shows how it went: the hub never hears it finish.
      return { tone: "quiet", text: item.permission === undefined ? `Approved${who}, running…` : `Approved${who}` };
    case "ran": {
      // No exit code: a signal or the timeout ended it.
      if (item.exitCode === undefined) return { tone: "warning", text: time === undefined ? `Approved${who}, stopped before it finished` : `Approved${who}, stopped after ${time}` };
      const ran = time === undefined ? `Approved${who} and ran` : `Approved${who}, ran in ${time}`;
      return item.exitCode === 0 ? { tone: "success", text: ran } : { tone: "danger", text: `${ran}, exit ${String(item.exitCode)}` };
    }
    case "failed":
      return { tone: "danger", text: `Approved${who}, didn't run` };
    case "denied":
      return { tone: "quiet", text: who === "" ? "Denied, nothing ran" : `Denied${who}` };
    default:
      return NEWER;
  }
};

/** The one line an answered secret folds to, or undefined while it waits. */
export const secretOutcome = (item: SecretRequestItem): Outcome | undefined => {
  // The fingerprint stays in the data: a raw hash is never UI text.
  const signIn = item.secureInput?.signIn;
  if (item.state === "stored" && signIn !== undefined) {
    // Given, but its page couldn't be typed in then: fleetd keeps it sealed and its agent, woken, has it filled.
    if (signIn.held !== undefined) return { tone: "success", text: codeOnly(signIn.fields) ? "Code passed to the agent, sealed" : "Passed to the agent, sealed" };
    // A code's form saves only the authenticator secret.
    if (codeOnly(signIn.fields)) return { tone: "success", text: signIn.saved === undefined ? "Code filled in" : "Code filled in, secret saved to Vault" };
    return { tone: "success", text: signIn.saved === undefined ? "Filled in" : "Filled in, saved to Vault" };
  }
  if (item.state === "stored") return { tone: "success", text: item.secureInput === undefined ? "Secret saved" : "Entered and filled in" };
  // Withdrawn by a person (sign_in_dismiss), else by its agent or the workspace once nobody needed it.
  if (item.state === "withdrawn") return { tone: "quiet", text: item.by?.startsWith("human:") !== true ? "Request withdrawn" : signIn === undefined ? "Skipped" : "Dismissed" };
  if (item.state === "open") return undefined;
  return NEWER;
};

/** The lead's line without its code marks, for a folded row's plain text. */
export const plain = (text: string): string => text.replace(/`/gu, "");

/** What an answered secret was for, in the lead's words: its key is a slug, never row text. */
export const secretTitle = (item: SecretRequestItem): string =>
  item.secureInput === undefined
    ? plain(item.text)
    : item.secureInput.signIn !== undefined
      ? item.secureInput.label
      : `${item.secureInput.label} for ${item.secureInput.site.name}`;
