// `claude auth login` in `fleetd init`, on a terminal of its own rather than the person's: handed the terminal, its
// "Paste code here" prompt never ends (each Enter says "Invalid code" again; Ctrl-D, Esc and Ctrl-C are ignored).
// One browser trip: with a screen, claude opens the sign-in page and its callback ends the wait by itself; without
// one, fleetd shows the link once and takes the page's code. A single Enter (or Ctrl-D) skips the login, which the
// app's Connect a model can still do.
import { Logins } from "../../node/runner/login.ts";
import type { Checklist } from "./checklist.ts";
import type { Ui } from "./wizard.ts";

/** A desktop session a browser could open in: always on macOS, an X or Wayland display on Linux. */
export const hasDisplay = () => process.platform === "darwin" || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

/**
 * Logs claude in with `argv` (its `auth login`, here or over SSH): its link, then the code the page shows. `here`: it
 * runs on this machine, so with a screen it opens the page itself and a sign-in there ends it alone. "in" once signed
 * in; "skipped" when the person pressed Enter (or Ctrl-D, or nobody is there); "failed", with why said.
 */
export async function claudeLogin(ui: Ui, list: Checklist, argv: string[], here: boolean, logins = new Logins()): Promise<"in" | "skipped" | "failed"> {
  const browser = here && hasDisplay();
  list.start("Starting Claude's sign-in");
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  let url: string;
  try {
    url = await logins.start(argv, env, { browser });
  } catch (error) {
    list.warn("Claude sign-in", (error as Error).message);
    return "failed";
  }
  list.stopSpinner();
  // The link once: with a screen the browser opened on it, and it's there for a browser that didn't.
  list.note(`${browser ? "Sign in to Claude in the browser that opened, or open" : "Open this link and sign in to Claude"}:\n${url}`);
  /** claude's words, without the command that said them. */
  const words = (error: unknown) => (error as Error).message.replace(/^.*? failed: /, "").replace(/\.+$/, "");
  let failure: string | undefined;
  /** The sign-in finished in the browser by itself; one that ended badly is said once the prompt is over. */
  const ended = async () => {
    if (!browser || !logins.waiting) return false;
    try {
      return (await logins.ended()) !== undefined;
    } catch (error) {
      failure = words(error);
      return true;
    }
  };
  try {
    for (;;) {
      // With a screen, the sign-in ends this prompt by itself; a page that shows a code instead takes it here too.
      // The code signs in to the person's Claude account: it doesn't show as it is typed or pasted.
      const typed = await ui.secretUntil(list, browser ? "Waiting for your sign-in (or paste its code, hidden · Enter to skip): " : "Code the page shows (hidden, Enter to skip): ", ended);
      if (typed === "ended") {
        if (failure === undefined) return "in";
        list.warn("Claude sign-in", failure);
        return "failed";
      }
      // Ctrl-D, or nobody at the terminal.
      if (typed === undefined) return "skipped";
      // Esc then Enter is an empty one too.
      const code = typed.replace(/\p{Cc}/gu, "");
      if (code === "") {
        // The Enter that came as the sign-in finished is no skip.
        if (browser && (await ended()) && failure === undefined) return "in";
        return "skipped";
      }
      try {
        await logins.finish(code);
        return "in";
      } catch (error) {
        if (!logins.waiting) {
          list.warn("Claude sign-in", words(error));
          return "failed";
        }
        list.note(`${words(error)}. Paste it again, or press Enter to skip.`);
      }
    }
  } finally {
    logins.end();
  }
}
