// Report a problem from the page (shared/support.ts): the desktop app's main writes the mail with its diagnostics; the
// web app writes it here, with the build and the browser, and the person's mail app opens on it.
import { reportMail } from "../../shared/support";
import { onWeb } from "./web";

/** Opens a mail to support; `details`: what failed (an error card's Copy details), above what the app knows. */
export const reportProblem = (details?: string): void => {
  const { app } = window.fleetd;
  if (!onWeb() && app.reportProblem !== undefined) {
    void app.reportProblem(details);
    return;
  }
  const known = [details ?? "", `fleetd web ${window.fleetd.version}`, navigator.userAgent].filter((d) => d !== "").join("\n");
  window.location.assign(reportMail(known));
};
