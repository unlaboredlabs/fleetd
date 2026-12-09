// What the window holds that a reload would lose, such as a chat draft's files (only its words are kept) or an editor's
// unsaved text (Settings' instructions, prompts, memory, skills, automations and vault items; a steer): the web page
// switches to a new build by itself only while none holds anything (src/web/build.ts), and the desktop app installs a
// downloaded update at a quiet moment only then (main/index.ts asks `fleetdHeldOnReload`).
import { useEffect } from "react";

const holds = new Set<() => boolean>();

/** `holding` says, when asked, whether its part of the window holds anything now. */
export const holdOnReload = (holding: () => boolean): void => void holds.add(holding);
/** A screen's unsaved edit (a Settings editor's text): holds while `holding` and the screen is open. */
export function useHoldOnReload(holding: boolean): void {
  useEffect(() => {
    if (!holding) return undefined;
    const held = () => true;
    holds.add(held);
    return () => void holds.delete(held);
  }, [holding]);
}
/** Whether any part of the window holds what a reload would lose. */
export const heldOnReload = (): boolean => [...holds].some((holding) => holding());

// For the desktop app's main process, which asks the page by executeJavaScript: no preload, no IPC channel.
(globalThis as { fleetdHeldOnReload?: () => boolean }).fleetdHeldOnReload = heldOnReload;
