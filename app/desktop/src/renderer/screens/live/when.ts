// When something happened, in words: an age and a day-stamped time, measured, never estimated. Chat, the panel's
// lists and the settings pages say times through these. The time of day is the person's own clock (shared/clock.ts):
// "2:02 PM" on a US computer, "14:02" on a British one.
import { clock } from "../../../shared/clock";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** An age: "<1m", "4m", "3h", "2d". */
export const age = (ms: number): string => {
  const m = Math.floor(Math.max(0, ms) / MIN);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  if (m < 2880) return `${Math.floor(m / 60)}h`;
  return `${Math.floor(m / 1440)}d`;
};

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const sameDay = (a: Date, b: Date): boolean => a.toDateString() === b.toDateString();

/**
 * A time in the viewer's zone and clock, always with its day: "today 14:02", "yesterday 16:40", "Thu 14:02" within the week,
 * then "Oct 12", and "Oct 12, 2025" from another year. A bare "08:18" can't say which day it was.
 */
export const when = (iso: string, nowMs: number): string => {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const now = new Date(nowMs);
  const hm = clock(t);
  if (sameDay(t, now)) return `today ${hm}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(t, yesterday)) return `yesterday ${hm}`;
  if (Math.abs(t.getTime() - nowMs) < 6 * DAY) return `${DAYS[t.getDay()] ?? ""} ${hm}`;
  const date = `${MONTHS[t.getMonth()] ?? ""} ${t.getDate()}`;
  return t.getFullYear() === now.getFullYear() ? date : `${date}, ${t.getFullYear()}`;
};

/** The whole stamp for a hover: "Thu Oct 22, 14:02". */
export const fullWhen = (iso: string): string => {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  return `${DAYS[t.getDay()] ?? ""} ${MONTHS[t.getMonth()] ?? ""} ${t.getDate()}, ${clock(t)}`;
};
