// The system's own clock setting. The app is packaged with one language, so Chromium says every time as American
// English does, whatever the Mac says; and its 24-hour switch (System Settings › General › Date & Time) is in no locale.
import { app, systemPreferences } from "electron";
import { hours24In } from "../shared/clock";

/** Whether the system says times on a 24-hour clock: its switch, else its region's way; null where neither tells. */
export const systemHours24 = (): boolean | null => {
  if (process.platform === "darwin") {
    if (systemPreferences.getUserDefault("AppleICUForce24HourTime", "boolean")) return true;
    if (systemPreferences.getUserDefault("AppleICUForce12HourTime", "boolean")) return false;
  }
  try {
    return hours24In(app.getSystemLocale());
  } catch {
    // A locale no one knows ("C" on Linux).
    return null;
  }
};

/** The same as the page's argument (preload/index.ts). */
export const hoursArgument = (): string[] => {
  const h = systemHours24();
  return h === null ? [] : [`--fleetd-hours=${h ? "24" : "12"}`];
};
