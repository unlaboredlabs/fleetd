// The time of day a line names, such as the earliest fleetd's computers start more after their own account's limit
// refused a start, in the person's own time. Pure, so the thread, the menu and the phone say the same.

import { clock } from "./clock";

/** "12:18 PM" or "12:18", as the chat around it says a time (clock.ts), in `timeZone` (absent: this device's). */
export const clockAt = (ms: number, timeZone?: string): string => clock(ms, timeZone);
