// Report a problem: one mail to support, from wherever a person gets stuck (the Help menu, the You menu, an error card,
// the web app's sign-in page). It opens in the person's own mail app with what the app knows filled in under a space
// for their words, so they see everything that is sent and send it themselves. Nothing goes anywhere on its own.
import { SUPPORT_EMAIL } from "./billing";

export const REPORT_PROBLEM = "Report a problem";

/** What the app knows is cut to this many characters: a longer mailto: link is refused by some mail apps. */
export const REPORT_DETAILS_MAX = 1_500;

/** The mailto: link for a report: `details` is what the app knows (version, system, an error), cut to fit. */
export const reportMail = (details: string): string => {
  const known = details.trim().slice(0, REPORT_DETAILS_MAX);
  const body = ["What happened, and what did you expect?", "", "", "", ...(known === "" ? [] : ["-- What the app knows --", known])].join("\n");
  return `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent("A problem with fleetd")}&body=${encodeURIComponent(body)}`;
};
