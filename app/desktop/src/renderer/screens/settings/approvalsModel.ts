// A bot's Ask me before it acts (project_approvals, W239), as pure functions: its three answers in the person's words
// (a new bot starts at Never, W588; one made before keeps the answer it had), each one's meaning for its hover (D786: the
// picked one says what it does, in its tooltip now that rows carry no line at rest), and each action that ran without
// asking as a log row. The stored values stay checker, ask and yolo.
import type { AutoApproved, ApprovalMode } from "../../../shared/contracts";

export const ASK_TITLE = "Ask me before it acts";

export const MODES: ReadonlyArray<{ readonly mode: ApprovalMode; readonly label: string; readonly description: string }> = [
  {
    mode: "checker",
    label: "When unsure",
    description:
      "A separate AI model checks each risky action first. What you asked for runs and shows as one line in the chat; it asks you when unsure, and blocks anything that looks planted by a website or email. It sees the action, never the mail or pages the lead read.",
  },
  {
    mode: "ask",
    label: "Every send",
    description: "Sends, shares, final confirms and the lead’s first visit to a site you didn’t name wait for you. Its agents open sites without asking.",
  },
  {
    mode: "yolo",
    label: "Never",
    description: "Nothing asks, and each action shows in the Audit log. A new bot starts here.",
  },
];

/** What every answer keeps, Never included. */
export const FLOORS =
  "Whatever the answer: no moving money or trading, no passwords or keys sent out, and nothing that would wipe the computer. A purchase with your card fills at the checkout without asking; paying through a connected app or a payment command asks you first.";

/** Why one action ran without asking: the checker's reason, or that the bot never asks. */
export const logWhy = (e: AutoApproved): string => (e.by === "yolo" ? "Set to never ask" : e.reason === undefined ? "The checker let it through" : `Checker: ${e.reason}`);
