// The system's own clock setting. The app is packaged with one language, so Chromium says every time as American
// English does, whatever the Mac says; and its 24-hour switch (System Settings › General › Date & Time) is in no locale.
import { app, systemPreferences } from "electron";

/**
 * Whether the system's region says the hour on a 24-hour clock. Asked of the region itself: a formatter knows no English
 * of Russia's and says it as an American would. macOS adds its own settings after an @, which Intl refuses, a region
 * other than the language's among them ("en-US@rg=dezzzz": American English, Germany's formats).
 */
const regionHours24 = (): boolean => {
  const [tag = "", settings = ""] = app.getSystemLocale().split("@");
  const region = /(?:^|;)rg=([a-z]{2})/iu.exec(settings)?.[1];
  const cycle = new Intl.Locale(tag, region === undefined ? {} : { region }).getHourCycles()[0];
  return cycle === "h23" || cycle === "h24";
};

/** Whether the system says times on a 24-hour clock: its switch, else its region's way; null where neither tells. */
export const systemHours24 = (): boolean | null => {
  if (process.platform === "darwin") {
    if (systemPreferences.getUserDefault("AppleICUForce24HourTime", "boolean")) return true;
    if (systemPreferences.getUserDefault("AppleICUForce12HourTime", "boolean")) return false;
  }
  try {
    return regionHours24();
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
