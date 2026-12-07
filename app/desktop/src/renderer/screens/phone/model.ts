// The Phone tab's words (PhonePane.tsx): which Macs lend a phone, and how each phone stands, in a word.
import type { MachinePhone, MachineRolesEntry } from "../../../shared/contracts";
import type { TextTone } from "../../ui";

/** The Macs whose phone agents may borrow, by name; none from a hub whose answer has no machines. */
export const phoneMacs = (machines: readonly MachineRolesEntry[] | undefined): readonly MachineRolesEntry[] =>
  (machines ?? []).filter((m) => m.phone?.on === true).slice().sort((a, b) => a.name.localeCompare(b.name));

/** How the phone reaches its Mac, in words. */
export const connectionWords = (phone: MachinePhone): string | undefined =>
  phone.name === undefined ? undefined : phone.connection === "usb" ? "USB" : phone.connection === "wifi" ? "Wi-Fi" : "not connected";

/** The setup a lend waits on (the Mac's problemOf, phone.ts): the test runner builds at the first lend by itself, and
 * the camera only makes the live view smooth. */
const NEEDED = new Set(["trusted", "developer_mode", "signing"]);

/** The phone's state in a word, coloured as it means: what stands in the way first, then who has it. */
export const statusOf = (phone: MachinePhone, online: boolean): { word: string; tone: TextTone } => {
  if (!online) return { word: "Mac offline", tone: "warning" };
  if (phone.name === undefined || phone.connection === "none") return { word: "Unplugged", tone: "warning" };
  if (phone.checks.some((c) => !c.ok && NEEDED.has(c.id))) return { word: "Setup left", tone: "warning" };
  if (phone.locked === true) return { word: "Locked", tone: "warning" };
  if (phone.holder !== undefined) return { word: phone.holder.person === true ? "In use" : "Lent", tone: "success" };
  return { word: "Free", tone: "quiet" };
};
