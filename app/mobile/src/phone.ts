// The Mac's real iPhone on the phone, as plain logic (screens/Phone.tsx shows it): which Macs lend one, how each
// phone stands in a word, and which of a chat's screens are its lends. The desktop's Phone tab says the same
// (app/desktop/src/renderer/screens/phone/model.ts).
import type { BrowserSession, MachinePhone, MachineRolesEntry } from "./desktop";

/** The Macs whose phone agents may borrow, by name. */
export const phoneMacs = (machines: readonly MachineRolesEntry[] | undefined): readonly MachineRolesEntry[] =>
  (machines ?? [])
    .filter((m) => m.phone?.on === true)
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name));

/** How the phone reaches its Mac, in words. */
export const connectionWords = (phone: MachinePhone): string | undefined =>
  phone.name === undefined ? undefined : phone.connection === "usb" ? "USB" : phone.connection === "wifi" ? "Wi-Fi" : "not connected";

/** The setup a lend waits on (the Mac's problemOf, phone.ts): the test runner builds at the first lend by itself, and
 * the camera only makes the live view smooth. */
const NEEDED = new Set(["trusted", "developer_mode", "signing"]);

export type PhoneTone = "success" | "warning" | "danger" | "secondary";

/** The phone's state in a word: what stands in the way first, then who has it. */
export const phoneStatus = (phone: MachinePhone, online: boolean): { word: string; tone: PhoneTone } => {
  if (!online) return { word: "Mac offline", tone: "warning" };
  if (phone.name === undefined || phone.connection === "none") return { word: "Unplugged", tone: "warning" };
  if (phone.checks.some((c) => !c.ok && NEEDED.has(c.id))) return { word: "Setup left", tone: "warning" };
  if (phone.locked === true) return { word: "Locked", tone: "warning" };
  if (phone.holder !== undefined) return phone.holder.person === true ? { word: "In use", tone: "secondary" } : { word: "Lent", tone: "success" };
  return { word: "Free", tone: "success" };
};

/** A lend of the phone's screen: the Phone sheet lists them, Screens doesn't. */
export const isPhone = (s: BrowserSession): boolean => s.phone === true;

/** The screens a chat shows under Screens: every one but the phone's lends. */
export const notPhone = (sessions: readonly BrowserSession[] | undefined): readonly BrowserSession[] | undefined => sessions?.filter((s) => !isPhone(s));
