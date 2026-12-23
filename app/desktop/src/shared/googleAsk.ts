// What an approval card shows of a call a bot sends through Google: who gets it and what it says, read from the exact
// input the call runs with once approved (`ToolPreview.input`), never from the bot's own words. Only fleetd's own
// tools, whose arguments are known (the hub's google/tools.ts). Pure, and shared with the phone: both cards say the same.
import type { ToolPreview } from "./contracts";

export type AskField = {
  readonly label: string;
  /** Exactly as sent, or as Google has it: one text, or each address of a list. */
  readonly values: readonly string[];
  /** The mail a reply answers: who wrote it. */
  readonly from?: string;
  /** fleetd's own words: what couldn't be looked up, or what a change does. */
  readonly note?: string;
};

export type GoogleAsk = {
  /** After "<the bot> wants to". */
  readonly wants: string;
  readonly app: "Gmail" | "Calendar" | "Drive";
  readonly fields: readonly AskField[];
  /** The text that goes out, as it will read. */
  readonly text?: { readonly label: string; readonly value: string };
};

type Kind = "text" | "list" | "yes";
/** Each tool's arguments: any other one, or one of another type, and the card shows as any connection's does. */
const ARGS: Readonly<Record<string, Readonly<Record<string, Kind>>>> = {
  gmail_send: { to: "list", cc: "list", bcc: "list", subject: "text", body: "text" },
  gmail_reply: { thread_id: "text", to: "list", cc: "list", bcc: "list", body: "text" },
  calendar_create_event: { title: "text", start: "text", end: "text", timezone: "text", guests: "list", location: "text", description: "text", meet: "yes", calendar: "text" },
  calendar_update_event: { event_id: "text", title: "text", start: "text", end: "text", timezone: "text", guests: "list", location: "text", description: "text", calendar: "text" },
  drive_share: { file_id: "text", with: "text", role: "text", message: "text" },
};
const NEEDS: Readonly<Record<string, readonly string[]>> = {
  gmail_send: ["to", "subject", "body"],
  gmail_reply: ["thread_id", "to", "body"],
  calendar_create_event: ["title", "start", "end", "guests"],
  calendar_update_event: ["event_id"],
  drive_share: ["file_id", "with", "role"],
};
const ROLES: Readonly<Record<string, string>> = { reader: "Can view", commenter: "Can comment", writer: "Can edit" };

const fits = (kind: Kind, v: unknown): boolean =>
  kind === "text" ? typeof v === "string" : kind === "yes" ? typeof v === "boolean" : Array.isArray(v) && v.every((x) => typeof x === "string");

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
type At = { readonly day: string; readonly time: string | undefined; readonly ms: number };

/** `2026-02-03`, or `2026-02-03T12:30:00`; undefined for a day or a time there is none of. `back`: days before it. */
const at = (text: string, back = 0): At | undefined => {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
  if (m === null) return undefined;
  const [y, mo, d, h, mi, s] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i] ?? 0)) as [number, number, number, number, number, number];
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) return undefined;
  const shown = new Date(date.getTime() - back * 86_400_000);
  return {
    day: `${DAYS[shown.getUTCDay()] ?? ""} ${String(shown.getUTCDate())} ${MONTHS[shown.getUTCMonth()] ?? ""} ${String(shown.getUTCFullYear())}`,
    time: m[4] === undefined ? undefined : `${m[4]}:${m[5] ?? ""}${s === 0 ? "" : `:${m[6] ?? ""}`}`,
    ms: date.getTime(),
  };
};

/** An event's time as its own clock says it: "Tue 3 Feb 2026, 12:30–13:30". What can't be read shows as sent. */
export const when = (start: string, end: string): string => {
  const a = at(start);
  const b = at(end);
  if (a === undefined || b === undefined || b.ms <= a.ms || (a.time === undefined) !== (b.time === undefined)) return `${start} – ${end}`;
  if (a.time === undefined || b.time === undefined) {
    // Google takes whole days with the day after the last.
    const last = at(end, 1)?.day ?? end;
    return a.day === last ? `${a.day}, all day` : `${a.day} – ${last}, all day`;
  }
  return a.day === b.day ? `${a.day}, ${a.time}–${b.time}` : `${a.day}, ${a.time} – ${b.day}, ${b.time}`;
};

/** One end of a changed event's time, when the other stays: "Tue 3 Feb 2026, 12:30". */
const moment = (text: string, last: boolean): string => {
  const a = at(text);
  if (a === undefined) return text;
  return a.time === undefined ? (at(text, last ? 1 : 0)?.day ?? text) : `${a.day}, ${a.time}`;
};

/** Whom Google tells of a change that leaves an event's guests as they are. */
const told = (about: ToolPreview["about"]): string => {
  if (about?.guests === undefined) return "Couldn't look up who is invited. Google tells them all.";
  if (about.moreGuests === true) return "Google tells them, and others it doesn't name.";
  return about.guests.length === 0 ? "Google lists none." : "Google tells them.";
};

/** Undefined for any other card, and for one that can't be read whole, which shows as any connection's does. */
export const googleAsk = (p: ToolPreview): GoogleAsk | undefined => {
  const args = p.provider !== undefined && Object.hasOwn(ARGS, p.tool) ? ARGS[p.tool] : undefined;
  if (args === undefined) return undefined;
  let input: Record<string, unknown>;
  try {
    const read: unknown = JSON.parse(p.input);
    if (read === null || typeof read !== "object" || Array.isArray(read)) return undefined;
    // An argument given as null is one left out.
    input = Object.fromEntries(Object.entries(read).filter(([, v]) => v !== null));
  } catch {
    return undefined;
  }
  if (!Object.entries(input).every(([k, v]) => Object.hasOwn(args, k) && fits(args[k] ?? "text", v))) return undefined;
  if (NEEDS[p.tool]?.some((k) => input[k] === undefined || input[k] === "" || (Array.isArray(input[k]) && input[k].length === 0)) === true) return undefined;

  const text = (k: string): string => (typeof input[k] === "string" ? input[k] : "");
  const one = (label: string, k: string): AskField[] => (text(k) === "" ? [] : [{ label, values: [text(k)] }]);
  const many = (label: string, k: string): AskField[] => (Array.isArray(input[k]) && input[k].length > 0 ? [{ label, values: input[k] as string[] }] : []);
  // A mail breaks its line at \r\n as at \n.
  const says = (label: string, k: string) => (text(k) === "" ? {} : { text: { label, value: text(k).replace(/\r\n/g, "\n") } });
  const people = [...many("To", "to"), ...many("Cc", "cc"), ...many("Bcc", "bcc")];
  const zone = text("timezone") === "" ? "" : ` (${text("timezone")})`;
  const { about } = p;
  switch (p.tool) {
    case "gmail_send":
      return { wants: "send an email", app: "Gmail", fields: [...people, ...one("Subject", "subject")], ...says("Message", "body") };
    case "gmail_reply":
      return {
        wants: "send a reply",
        app: "Gmail",
        fields: [
          ...people,
          about === undefined
            ? { label: "Replies to", values: [], note: "Couldn't look up which email" }
            : { label: "Replies to", values: [about.title === "" ? "(no subject)" : about.title], ...(about.from === undefined ? { note: "Couldn't look up whom it's from" } : { from: about.from }) },
        ],
        ...says("Message", "body"),
      };
    case "calendar_create_event":
      return {
        wants: "send a calendar invitation",
        app: "Calendar",
        fields: [
          ...one("Title", "title"),
          { label: "When", values: [`${when(text("start"), text("end"))}${zone}`] },
          ...many("Guests", "guests"),
          ...one("Where", "location"),
          ...(input.meet === true ? [{ label: "Video", values: ["Google Meet link"] }] : []),
          ...one("Calendar", "calendar"),
        ],
        ...says("Notes", "description"),
      };
    case "calendar_update_event": {
      // Only what is given changes, and a text given empty takes the old one off.
      const change = (label: string, k: string): AskField[] => (input[k] === "" ? [{ label, values: [], note: "Removed" }] : one(label, k));
      const { start, end, guests } = input;
      const time: AskField[] =
        start !== undefined && end !== undefined
          ? [{ label: "New time", values: [`${when(text("start"), text("end"))}${zone}`] }]
          : start !== undefined
            ? [{ label: "New start", values: [`${moment(text("start"), false)}${zone}`] }]
            : end !== undefined
              ? [{ label: "New end", values: [`${moment(text("end"), true)}${zone}`] }]
              : one("New time zone", "timezone");
      const changes = [...change("New title", "title"), ...time, ...change("New place", "location")];
      if (changes.length === 0 && guests === undefined && input.description === undefined) return undefined;
      return {
        wants: "change a calendar event",
        app: "Calendar",
        fields: [
          about === undefined ? { label: "Event", values: [], note: "Couldn't look up which event" } : { label: "Event", values: [about.title === "" ? "(no title)" : about.title] },
          ...changes,
          guests === undefined
            ? { label: "Guests", values: about?.guests ?? [], note: `Not changed. ${told(about)}` }
            : { label: "Guests", values: guests as string[], note: (guests as string[]).length === 0 ? "Everyone is taken off" : "Anyone else is taken off" },
          ...(input.description === undefined ? [] : [{ label: "Notes", values: [], note: text("description") === "" ? "Removed" : "Replaced with this:" }]),
          ...one("Calendar", "calendar"),
        ],
        ...says("New notes", "description"),
      };
    }
    default: {
      const role = Object.hasOwn(ROLES, text("role")) ? ROLES[text("role")] : undefined;
      if (role === undefined) return undefined;
      const what = about?.folder === true ? "folder" : "file";
      return {
        wants: `share a ${what}`,
        app: "Drive",
        fields: [
          about === undefined || about.title === "" ? { label: "File", values: [text("file_id")], note: "Couldn't look up its name" } : { label: about.folder === true ? "Folder" : "File", values: [about.title] },
          ...one("With", "with"),
          { label: "Access", values: [role] },
        ],
        ...says("Note", "message"),
      };
    }
  }
};

/** A list of more than six shows its first five, and how many more there are. */
export const firstOf = (values: readonly string[]): readonly string[] => (values.length > 6 ? values.slice(0, 5) : values);

const LINES = 6;
const CHARS = 500;

/**
 * The start of a text too long for a card, which ends where a line or a word does; undefined for one that shows whole.
 * One only a little longer shows whole too.
 */
export const textStart = (text: string): string | undefined => {
  const lines = text.split("\n");
  if (lines.length <= LINES + 2 && text.length <= CHARS + 200) return undefined;
  let start = lines.slice(0, LINES).join("\n");
  if (start.length > CHARS) {
    // Whole characters: a cut inside one would show half of it.
    const cs = Array.from(start.slice(0, CHARS + 1));
    cs.pop();
    start = cs.join("");
    const space = Math.max(start.lastIndexOf(" "), start.lastIndexOf("\n"));
    if (space > CHARS / 2) start = start.slice(0, space);
  }
  return start.trimEnd();
};
