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

/** A day as its tile shows it. */
export type AskDay = { readonly weekday: string; readonly day: string; readonly month: string };

/** An event's time, for its tile and the words beside it. */
export type AskTime = {
  /** The day it starts on, when it can be read. */
  readonly day?: AskDay;
  /** What the tile doesn't say: the clock alone, or every day in words for one of several. */
  readonly words: string;
};

/** What a changed event is before the change, as Google has it. */
export type AskWas = { readonly time?: AskTime; readonly place?: string; readonly guests?: readonly string[] };

export type GoogleAsk = {
  readonly kind: "mail" | "reply" | "event" | "change" | "share";
  /** After "<the bot> wants to". */
  readonly wants: string;
  readonly app: "Gmail" | "Calendar" | "Drive";
  /** The Google account it goes out from, with the word before it. */
  readonly account?: { readonly how: "from" | "as"; readonly address: string };
  /** The two answers, the same in every app. */
  readonly yes: string;
  readonly no: string;
  /** Every fact of the call, in order: a card shows each of them. */
  readonly fields: readonly AskField[];
  /** An event's time as it will be: absent when it stays. */
  readonly time?: AskTime;
  readonly zone?: string;
  readonly was?: AskWas;
  /** A changed event's guests: `fields` lists who they become, or who they stay. */
  readonly guests?: "new" | "kept";
  /** The text that goes out, as it will read. */
  readonly text?: { readonly label: string; readonly value: string };
};

type Kind = "text" | "list" | "yes";
/** Each tool's arguments: any other one, or one of another type, and the card shows as any connection's does. */
const ARGS: Readonly<Record<string, Readonly<Record<string, Kind>>>> = {
  gmail_send: { to: "list", cc: "list", bcc: "list", subject: "text", body: "text" },
  gmail_reply: { thread_id: "text", to: "list", cc: "list", bcc: "list", body: "text" },
  gmail_send_draft: { draft_id: "text" },
  calendar_create_event: { title: "text", start: "text", end: "text", timezone: "text", guests: "list", location: "text", description: "text", meet: "yes", calendar: "text" },
  calendar_update_event: { event_id: "text", title: "text", start: "text", end: "text", timezone: "text", guests: "list", location: "text", description: "text", calendar: "text" },
  drive_share: { file_id: "text", with: "text", role: "text", message: "text" },
};
const NEEDS: Readonly<Record<string, readonly string[]>> = {
  gmail_send: ["to", "subject", "body"],
  gmail_reply: ["thread_id", "to", "body"],
  gmail_send_draft: ["draft_id"],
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

/** `Ana Ruiz <ana@example.com>` in its two parts; anything else is an address or a name alone, as written. */
export const person = (text: string): { readonly name?: string; readonly address: string } => {
  const m = /^\s*"?([^"<>]*[^"<>\s])"?\s*<([^<>\s]+)>\s*$/u.exec(text);
  return m?.[1] === undefined || m[2] === undefined ? { address: text } : { name: m[1], address: m[2] };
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

/** PATCH_EVENT keeps the duration when given only a start. The lookup puts both old times on the requested clock. */
const movedEnd = (about: ToolPreview["about"], start: string, zone: string | undefined): string | undefined => {
  const a = at(about?.start ?? "");
  const b = at(about?.end ?? "");
  const next = at(start);
  if (!a || !b || !next || b.ms <= a.ms) return undefined;
  if (a.time === undefined && b.time === undefined && next.time === undefined) {
    // Whole days have an exclusive end and no time zone.
    return new Date(next.ms + (b.ms - a.ms)).toISOString().slice(0, 10);
  }
  if (!a.time || !b.time || !next.time || !zone || zone !== about?.timezone) return undefined;
  try {
    // As in the hub's local(), Swedish writes the date and time in the format at() reads.
    const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "medium" });
    const local = (ms: number) => clock.format(ms).replace(" ", "T");
    const wall = (ms: number) => at(local(ms))?.ms;
    // Try the offsets on either side of a possible clock change. A skipped or repeated time has no unique instant.
    const instant = (ms: number): number | undefined => {
      const matches = new Set<number>();
      for (const sample of [ms - 86_400_000, ms + 86_400_000]) {
        const shown = wall(sample);
        if (shown === undefined) return undefined;
        const candidate = ms - (shown - sample);
        if (wall(candidate) === ms) matches.add(candidate);
      }
      return matches.size === 1 ? [...matches][0] : undefined;
    };
    const from = instant(a.ms);
    const to = instant(b.ms);
    const moved = instant(next.ms);
    if (from === undefined || to === undefined || moved === undefined || to <= from) return undefined;
    return local(moved + (to - from));
  } catch {
    return undefined;
  }
};

/** One end of a changed event's time: "Tue 3 Feb 2026, 12:30". */
const moment = (text: string, last: boolean): string => {
  const a = at(text);
  if (a === undefined) return text;
  return a.time === undefined ? (at(text, last ? 1 : 0)?.day ?? text) : `${a.day}, ${a.time}`;
};

const tile = (text: string): AskDay | undefined => {
  const [weekday, day, ...month] = at(text)?.day.split(" ") ?? [];
  return weekday === undefined || day === undefined ? undefined : { weekday, day, month: month.join(" ") };
};

/** The same time for a tile and the words beside it. One end alone says which it is. */
const timeOf = (start: string | undefined, end: string | undefined, withTile = true): AskTime | undefined => {
  if (start === undefined && end === undefined) return undefined;
  if (start === undefined || end === undefined) {
    const words = moment(start ?? end ?? "", start === undefined);
    return { words: start === undefined ? `Ends ${words}` : `Starts ${words}` };
  }
  const words = when(start, end);
  const day = withTile ? tile(start) : undefined;
  if (day === undefined || words.startsWith(start)) return { words };
  const whole = `${at(start)?.day ?? ""}, `;
  const rest = words.startsWith(whole) ? words.slice(whole.length) : words;
  // One that ends on another day names both.
  return { day, words: rest === "all day" ? "All day" : / – /u.test(rest) ? words : rest };
};

const sameDay = (a: AskTime | undefined, b: AskTime | undefined): boolean => a?.day?.day === b?.day?.day && a?.day?.month === b?.day?.month;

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
  const account = (how: "from" | "as") => (p.account === undefined ? {} : { account: { how, address: p.account } });
  const send = { yes: "Send it", no: "Don't send", ...account("from") };
  switch (p.tool) {
    case "gmail_send":
      return { kind: "mail", wants: "send an email", app: "Gmail", ...send, fields: [...people, ...one("Subject", "subject")], ...says("Message", "body") };
    case "gmail_reply":
      return {
        kind: "reply",
        wants: "send a reply",
        app: "Gmail",
        ...send,
        fields: [
          ...people,
          about === undefined
            ? { label: "Replies to", values: [], note: "Couldn't look up which email" }
            : { label: "Replies to", values: [about.title === "" ? "(no subject)" : about.title], ...(about.from === undefined ? { note: "Couldn't look up whom it's from" } : { from: about.from }) },
        ],
        ...says("Message", "body"),
      };
    case "gmail_send_draft":
      return {
        kind: "mail",
        wants: "send a saved draft",
        app: "Gmail",
        ...send,
        ...(about?.to === undefined
          ? { fields: [{ label: "Draft", values: [], note: "Couldn't read all of the draft. Open it in Gmail before you say yes." }] }
          : {
              fields: [
                { label: "To", values: about.to },
                { label: "Subject", values: [about.title === "" ? "(no subject)" : about.title] },
              ],
              ...(about.text === undefined || about.text === "" ? {} : { text: { label: "Message", value: about.text.replace(/\r\n/g, "\n") } }),
            }),
      };
    case "calendar_create_event":
      return {
        kind: "event",
        wants: "send a calendar invitation",
        app: "Calendar",
        ...send,
        time: timeOf(text("start"), text("end")) ?? { words: "" },
        ...(text("timezone") === "" ? {} : { zone: text("timezone") }),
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
      // A text given empty takes the old one off.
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
      const zoned = text("timezone") === "" ? about?.timezone : text("timezone");
      const from = typeof start === "string" ? start : about?.start;
      const to = typeof end === "string" ? end : typeof start === "string" ? movedEnd(about, start, zoned) : undefined;
      const moved = start === undefined && end === undefined ? undefined : timeOf(from, to);
      // Without a new day tile there's nowhere above it for the old date. Keep it in the struck text.
      const before = about === undefined ? undefined : timeOf(about.start, about.end, moved === undefined || moved.day !== undefined);
      return {
        kind: "change",
        wants: "change a calendar event",
        app: "Calendar",
        yes: "Change it",
        no: "Don't change",
        ...account("as"),
        ...(moved === undefined ? {} : { time: moved }),
        ...(zoned === undefined ? {} : { zone: zoned }),
        guests: guests === undefined ? "kept" : "new",
        was: {
          ...(before === undefined ? {} : { time: before }),
          ...(about?.location === undefined ? {} : { place: about.location }),
          ...(about?.guests === undefined || about.moreGuests === true ? {} : { guests: about.guests }),
        },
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
        kind: "share",
        wants: `share a ${what}`,
        app: "Drive",
        yes: "Share it",
        no: "Don't share",
        ...account("as"),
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

/** Part of a line: `text` as sent or as Google has it, `own` fleetd's words between. */
export type AskPiece = ({ readonly text: string; readonly own?: undefined } | { readonly own: string; readonly text?: undefined }) & {
  /** `old` goes and `new` comes in its place. */
  readonly as?: "quiet" | "strong" | "old" | "new";
  /** Someone: a name, and an address quieter than it. */
  readonly who?: true;
};

export type AskLine = {
  /** Before it, quiet. */
  readonly word?: string;
  readonly people?: readonly string[];
  /** Those of `people` that stand out, when not all do. */
  readonly strong?: readonly string[];
  /** All of `people` go. */
  readonly old?: true;
  readonly pieces?: readonly AskPiece[];
  /** The one a person looks for first. */
  readonly large?: true;
};

/** What is on a card, top to bottom, the same in every app: the thing as it reads once sent. */
export type AskSheet = {
  /** The day an event was on, over the one it moves to. */
  readonly oldDay?: string;
  readonly day?: AskDay;
  readonly above: readonly AskLine[];
  /** A mail's subject, an event's or a file's name; `quiet`, fleetd's words for one there is none of; `id`, a file's when it has no name. */
  readonly title?: { readonly text: string; readonly as?: "quiet" | "id" };
  readonly lines: readonly AskLine[];
};

const small = (text: string): string => `${text.slice(0, 1).toLowerCase()}${text.slice(1)}`;

export const askSheet = (ask: GoogleAsk): AskSheet => {
  const find = (label: string): AskField | undefined => ask.fields.find((f) => f.label === label);
  const first = (label: string): string | undefined => find(label)?.values[0];
  const quiet = (own: string): AskLine => ({ pieces: [{ own, as: "quiet" }] });

  if (ask.kind === "mail" || ask.kind === "reply") {
    const subject = first("Subject");
    const answers = find("Replies to");
    const mail = answers?.values[0];
    const draft = find("Draft")?.note;
    if (draft !== undefined) return { above: [quiet(draft)], lines: [] };
    return {
      above: [
        { word: "To", people: find("To")?.values ?? [], large: true },
        ...["Cc", "Bcc"].flatMap((word) => (find(word) === undefined ? [] : [{ word, people: find(word)?.values ?? [], strong: [] }])),
        ...(answers === undefined
          ? []
          : mail === undefined
            ? [quiet(answers.note ?? "")]
            : [
                {
                  word: "Replies to",
                  pieces: [
                    { text: mail },
                    ...(answers.from === undefined ? [] : [{ own: " from ", as: "quiet" } as const, { text: answers.from, who: true, as: "quiet" } as const]),
                    ...(answers.note === undefined ? [] : [{ own: `. ${answers.note}`, as: "quiet" } as const]),
                  ],
                },
              ]),
      ],
      ...(subject === undefined ? {} : { title: { text: subject } }),
      lines: [],
    };
  }

  if (ask.kind === "share") {
    const file = find("File") ?? find("Folder");
    return {
      above: [],
      title: { text: file?.values[0] ?? "", ...(file?.note === undefined ? {} : { as: "id" }) },
      lines: [
        ...(file?.note === undefined ? [] : [quiet(file.note)]),
        // Unbroken: what they can do reads at once.
        { word: "Gives access to", people: find("With")?.values ?? [], pieces: [{ own: ", who ", as: "quiet" }, { own: small(first("Access") ?? "").replace(" ", "\u00a0"), as: "strong" }], large: true },
      ],
    };
  }

  const changes = ask.kind === "change";
  const { was } = ask;
  const time = ask.time ?? was?.time;
  const event = find("Event");
  // One given as it is already changes nothing.
  const changed = (label: string, is: string | undefined): AskField | undefined => (is !== undefined && first(label) === is ? undefined : find(label));
  const renamed = changed("New title", event?.values[0]);
  const title = renamed ?? event ?? find("Title");
  const moved = changed("New place", was?.place);
  const place = first("Where") ?? (moved === undefined ? was?.place : undefined);
  const guests = find("Guests");
  const listed = ask.guests === "new";
  const off = listed ? (was?.guests ?? []).filter((g) => guests?.values.includes(g) !== true) : [];
  const zone = first("New time zone");
  const notes = find("Notes")?.note;
  const calendar = first("Calendar");
  const old = was?.time?.day === undefined || time?.day === undefined || sameDay(was.time, time) ? undefined : was.time.day;
  return {
    // Its year when that changes too.
    ...(old === undefined ? {} : { oldDay: `${old.weekday} ${old.day} ${old.month.slice(-4) === time?.day?.month.slice(-4) ? old.month.slice(0, 3) : old.month}` }),
    ...(time?.day === undefined ? {} : { day: time.day }),
    above: renamed !== undefined && event?.values[0] !== undefined ? [{ pieces: [{ text: event.values[0], as: "old" }] }] : [],
    ...(title === undefined ? {} : { title: title.values[0] === undefined ? { text: title === renamed ? "No title" : (title.note ?? ""), as: "quiet" } : { text: title.values[0] } }),
    lines: [
      ...(renamed !== undefined && event?.values[0] === undefined ? [quiet(`New title. ${event?.note ?? ""}`)] : []),
      ...(time === undefined
        ? []
        : [
            {
              large: true,
              pieces: [
                ...(ask.time === undefined || was?.time === undefined || was.time.words === time.words ? [] : [{ text: was.time.words, as: "old" } as const, { own: " " }]),
                { text: time.words, as: ask.time === undefined ? "quiet" : "new" },
                ...(ask.zone === undefined ? [] : [{ own: " " }, { text: ask.zone, as: "quiet" } as const]),
              ],
            } as const,
          ]),
      ...(zone === undefined ? [] : [{ word: "New time zone", pieces: [{ text: zone, as: "new" } as const] }]),
      ...(place === undefined ? [] : [{ pieces: [changes ? ({ text: place, as: "quiet" } as const) : { text: place }] }]),
      ...(moved === undefined
        ? []
        : [
            {
              pieces: [
                ...(was?.place === undefined ? [] : [{ text: was.place, as: "old" } as const, { own: " " }]),
                moved.values[0] === undefined ? ({ own: was?.place === undefined ? "Place removed" : (moved.note ?? ""), as: "quiet" } as const) : ({ text: moved.values[0], as: "new" } as const),
              ],
            },
          ]),
      ...(find("Video") === undefined ? [] : [{ pieces: [{ own: first("Video") ?? "" }] }]),
      ...(guests === undefined || guests.values.length === 0
        ? []
        : [{ word: "With", people: guests.values, ...(changes ? { strong: listed ? guests.values.filter((g) => was?.guests?.includes(g) !== true) : [] } : {}) }]),
      ...(off.length > 0
        ? [{ word: "Takes off", people: off, old: true, pieces: [{ own: " and anyone else", as: "quiet" }] } as const]
        : guests?.note === undefined
          ? []
          : [quiet(listed || guests.values.length > 0 ? guests.note : `Guests ${small(guests.note)}`)]),
      ...(calendar === undefined ? [] : [{ word: "On calendar", pieces: [{ text: calendar }] }]),
      ...(notes === undefined ? [] : [quiet(`Notes ${small(notes)}`)]),
    ],
  };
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
