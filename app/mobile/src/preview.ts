// Share links on the phone: a chat's preview card opens one signed in. The workspace gives a
// one-time way in (`share_link_open`) and the in-app browser opens it, so the preview's cookie stays with that page.
// When nothing answers on the link's port the card says the preview stopped, with Restart when its agent shared the
// command that starts it.
// A share link's sign-in page sends a browser that isn't signed in here with `fleetd://preview?url=<the link>`.
import * as WebBrowser from "expo-web-browser";
import { Alert } from "react-native";
import type { Session } from "./session";

export { previewOf, untilWords } from "./previewLink";

/** Nothing answers on the link's port: whether Restart can start its server, and why a Restart didn't. */
export type Stopped = { restartable: boolean; why?: string };

/** Opens link `name` signed in, at `to`; says why not when the workspace refuses. With `restart`, the workspace starts
 * the link's server again first when its port doesn't answer. Says when the preview stopped instead of opening it. */
export async function openPreview(session: Session, name: string, to = "/", restart = false): Promise<Stopped | undefined> {
  const got = await session.call("share_link_open", { name, ...(to === "/" ? {} : { to }), ...(restart ? { restart: true } : {}) });
  if (!got.ok) return void Alert.alert("The preview didn't open", got.error.fix === undefined ? got.error.message : `${got.error.message} ${got.error.fix}`);
  if (got.output.stopped === true || got.output.url === undefined) return { restartable: got.output.restartable === true, ...(got.output.why === undefined ? {} : { why: got.output.why }) };
  await WebBrowser.openBrowserAsync(got.output.url).catch(() => undefined);
  return undefined;
}

/** A preview opened from outside its card (a sign-in page's `fleetd://preview`) that stopped: says so, with Restart
 * when its agent shared the command that starts it. */
export function alertStopped(session: Session, name: string, to: string | undefined, s: Stopped | undefined): void {
  if (s === undefined) return;
  const why = s.why ?? (s.restartable ? "Nothing answers on its port." : "Nothing answers on its port. Ask the agent to share it again.");
  if (!s.restartable) return void Alert.alert("Preview stopped", why);
  Alert.alert("Preview stopped", why, [
    { text: "Cancel", style: "cancel" },
    { text: "Restart", onPress: () => void openPreview(session, name, to, true).then((again) => alertStopped(session, name, to, again === undefined ? undefined : { ...again, restartable: false })) },
  ]);
}
