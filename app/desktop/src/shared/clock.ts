// The time of day, said one way across the app: the person's own locale's clock ("9:02 AM" on a US Mac, "09:02" on a
// British one), as the OS says it. A Mac's own 24-hour or 12-hour switch, which no locale tells, comes from the desktop
// app's main process (followClock). Each formatter is made once: making one costs far more than using it.

const formats = new Map<string, Intl.DateTimeFormat>();

let told: boolean | null = null;

/** Says every time on a 24-hour clock, or a 12-hour one with false; null leaves it to the locale. */
export const followClock = (hours24: boolean | null): void => {
  told = hours24;
  formats.clear();
};

/** Whether `locale` says the hour on a 24-hour clock. */
export const hours24In = (locale: string | undefined): boolean => {
  const cycle = new Intl.DateTimeFormat(locale, { hour: "numeric" }).resolvedOptions().hourCycle;
  return cycle === "h23" || cycle === "h24";
};

/** A 24-hour clock writes its hour in two digits ("09:02"), as macOS does; a 12-hour one doesn't ("9:02 AM"). */
const hourOf = (locale: string | undefined): Intl.DateTimeFormatOptions =>
  told === null ? { hour: hours24In(locale) ? "2-digit" : "numeric" } : told ? { hour: "2-digit", hourCycle: "h23" } : { hour: "numeric", hourCycle: "h12" };

/**
 * The locale's clock, with `extra` fields (a weekday) before it, in `timeZone` (the person's own when absent).
 * `locale` only for tests: the app always says it in the person's own.
 */
export const clockFormat = (timeZone?: string, extra?: Intl.DateTimeFormatOptions, locale?: string): Intl.DateTimeFormat => {
  const key = `${locale ?? ""}|${timeZone ?? ""}|${extra === undefined ? "" : JSON.stringify(extra)}`;
  let f = formats.get(key);
  if (f === undefined) {
    f = new Intl.DateTimeFormat(locale, { ...extra, ...hourOf(locale), minute: "2-digit", ...(timeZone ? { timeZone } : {}) });
    formats.set(key, f);
  }
  return f;
};

/** A date with no time ("Nov 26, 2025", "26 Nov 2025"), in the locale's order and the person's zone; made once. */
export const dateFormat = (opts: Intl.DateTimeFormatOptions, timeZone?: string, locale?: string): Intl.DateTimeFormat => {
  const key = `date|${locale ?? ""}|${timeZone ?? ""}|${JSON.stringify(opts)}`;
  let f = formats.get(key);
  if (f === undefined) {
    f = new Intl.DateTimeFormat(locale, { ...opts, ...(timeZone ? { timeZone } : {}) });
    formats.set(key, f);
  }
  return f;
};

/** "9:02 AM" or "09:02", as the locale says it; "" for a time that can't be read. */
export const clock = (at: string | number | Date, timeZone?: string): string => {
  const ms = typeof at === "string" ? Date.parse(at) : typeof at === "number" ? at : at.getTime();
  return Number.isNaN(ms) ? "" : clockFormat(timeZone).format(ms);
};
