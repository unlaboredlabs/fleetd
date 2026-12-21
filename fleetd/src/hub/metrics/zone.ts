// Calendar days in an IANA time zone, as chrono_tz reads them (crates/fleetd/src/hub/metrics/compute.rs local_date,
// day_start; hub/status/rows.rs clock): from Intl, with one cached formatter per zone.

/** A calendar date: year, month 1-12, day 1-31. */
export type LocalDate = { y: number; m: number; d: number };

const formatters = new Map<string, Intl.DateTimeFormat>();
const zoneNames = new Map<string, string>();
const dayStarts = new Map<string, Map<number, number>>();
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_MS = 86_400_000;

const FORMAT_OPTS = {
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
} as const;

/** The zone `name` names, case-insensitively, as chrono_tz's from_str_insensitive; UTC for anything else. */
export function zone(name: string): string {
  const hit = zoneNames.get(name);
  if (hit !== undefined) return hit;
  let resolved = "UTC";
  try {
    const f = new Intl.DateTimeFormat("en-US", { timeZone: name, ...FORMAT_OPTS });
    resolved = f.resolvedOptions().timeZone;
    if (resolved !== "UTC" && !formatters.has(resolved)) {
      if (formatters.size >= 256) formatters.clear();
      formatters.set(resolved, f);
    }
  } catch {
    resolved = "UTC";
  }
  if (zoneNames.size >= 256) zoneNames.clear();
  zoneNames.set(name, resolved);
  return resolved;
}

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    if (formatters.size >= 256) formatters.clear();
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, ...FORMAT_OPTS });
    formatters.set(tz, f);
  }
  return f;
}

type WallNum = LocalDate & { h: number; min: number; s: number };
type Wall = WallNum & { weekday: string };

function wallNum(ms: number, tz: string): WallNum {
  if (tz === "UTC") {
    const t = new Date(ms);
    return {
      y: t.getUTCFullYear(),
      m: t.getUTCMonth() + 1,
      d: t.getUTCDate(),
      h: t.getUTCHours(),
      min: t.getUTCMinutes(),
      s: t.getUTCSeconds(),
    };
  }
  const f = formatter(tz);
  const str = f.format(ms);
  // en-US with 2-digit month/day/hour/minute/second and 4-digit year: "MM/DD/YYYY, HH:MM:SS" (20 chars).
  if (str.length === 20 && str.charCodeAt(2) === 47 && str.charCodeAt(5) === 47 && str.charCodeAt(10) === 44) {
    const m = (str.charCodeAt(0) - 48) * 10 + (str.charCodeAt(1) - 48);
    const d = (str.charCodeAt(3) - 48) * 10 + (str.charCodeAt(4) - 48);
    const y =
      (str.charCodeAt(6) - 48) * 1000 +
      (str.charCodeAt(7) - 48) * 100 +
      (str.charCodeAt(8) - 48) * 10 +
      (str.charCodeAt(9) - 48);
    const h = (str.charCodeAt(12) - 48) * 10 + (str.charCodeAt(13) - 48);
    const min = (str.charCodeAt(15) - 48) * 10 + (str.charCodeAt(16) - 48);
    const s = (str.charCodeAt(18) - 48) * 10 + (str.charCodeAt(19) - 48);
    return { y, m, d, h, min, s };
  }
  const out: Record<string, string> = {};
  for (const p of f.formatToParts(ms)) out[p.type] = p.value;
  return {
    y: Number(out.year),
    m: Number(out.month),
    d: Number(out.day),
    h: Number(out.hour),
    min: Number(out.minute),
    s: Number(out.second),
  };
}

/** The wall clock in `tz` at `ms`. */
export function wall(ms: number, tz: string): Wall {
  if (tz === "UTC") {
    const t = new Date(ms);
    return {
      y: t.getUTCFullYear(),
      m: t.getUTCMonth() + 1,
      d: t.getUTCDate(),
      h: t.getUTCHours(),
      min: t.getUTCMinutes(),
      s: t.getUTCSeconds(),
      weekday: WEEKDAYS[t.getUTCDay()] ?? "",
    };
  }
  const w = wallNum(ms, tz);
  return { ...w, weekday: WEEKDAYS[new Date(Date.UTC(w.y, w.m - 1, w.d)).getUTCDay()] ?? "" };
}

/** `tz`'s offset from UTC at `ms`, whole seconds. */
function offsetMs(ms: number, tz: string): number {
  const w = wallNum(ms, tz);
  const asUtc = Date.UTC(w.y, w.m - 1, w.d, w.h, w.min, w.s);
  return asUtc - (ms - (((ms % 1000) + 1000) % 1000));
}

export function localDate(ms: number, tz: string): LocalDate {
  const { y, m, d } = wallNum(ms, tz);
  return { y, m, d };
}

export const sameDate = (a: LocalDate, b: LocalDate) => a.y === b.y && a.m === b.m && a.d === b.d;

/** The date `days` after (or before) `date`. */
export function addDays(date: LocalDate, days: number): LocalDate {
  const t = new Date(Date.UTC(date.y, date.m - 1, date.d + days));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
export const dateText = (date: LocalDate) => `${pad(date.y, 4)}-${pad(date.m)}-${pad(date.d)}`;

/** The earliest instant whose wall clock in `tz` reads `date` at `h`:00, or undefined in a DST gap. */
function earliest(date: LocalDate, h: number, tz: string): number | undefined {
  const guess = Date.UTC(date.y, date.m - 1, date.d, h);
  const offsets = new Set([offsetMs(guess - DAY_MS, tz), offsetMs(guess, tz), offsetMs(guess + DAY_MS, tz)]);
  let best: number | undefined;
  for (const off of offsets) {
    const t = guess - off;
    const w = wallNum(t, tz);
    if (w.y === date.y && w.m === date.m && w.d === date.d && w.h === h && w.min === 0 && w.s === 0) {
      if (best === undefined || t < best) best = t;
    }
  }
  return best;
}

/** When `date` starts in `tz`: its midnight, or the first hour that exists where a DST gap swallows midnight. */
export function dayStart(date: LocalDate, tz: string): number {
  if (tz === "UTC") return Date.UTC(date.y, date.m - 1, date.d);
  const utcDay = Date.UTC(date.y, date.m - 1, date.d);
  let byDate = dayStarts.get(tz);
  const hit = byDate?.get(utcDay);
  if (hit !== undefined) return hit;
  let out: number | undefined;
  const prev = byDate?.get(utcDay - DAY_MS);
  if (prev !== undefined) {
    // Non-DST consecutive day fast path: 24h after the previous day's midnight reads this date at 00:00:00.
    // Any spring-forward (23h day or midnight gap) or fall-back (25h day or 00:00->23:00 repeat) shifts wall time off 00:00:00.
    const candidate = prev + DAY_MS;
    const w = wallNum(candidate, tz);
    if (w.y === date.y && w.m === date.m && w.d === date.d && w.h === 0 && w.min === 0 && w.s === 0) {
      out = candidate;
    }
  }
  if (out === undefined) {
    out = utcDay;
    for (let h = 0; h < 24; h++) {
      const t = earliest(date, h, tz);
      if (t !== undefined) {
        out = t;
        break;
      }
    }
  }
  if (!byDate) {
    if (dayStarts.size >= 64) dayStarts.clear();
    byDate = new Map();
    dayStarts.set(tz, byDate);
  }
  if (byDate.size >= 1024) byDate.clear();
  byDate.set(utcDay, out);
  return out;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "14:05" today in `tz`, "Mon 14:05" within six days, else "Oct 3 14:05" (status rows `clock`). */
export function clock(ms: number, now: number, tz: string): string {
  const t = wall(ms, tz);
  const hm = `${pad(t.h)}:${pad(t.min)}`;
  if (sameDate(t, localDate(now, tz))) return hm;
  if (Math.abs(ms - now) < 6 * DAY_MS) return `${t.weekday} ${hm}`;
  return `${MONTHS[t.m - 1]} ${t.d} ${hm}`;
}
