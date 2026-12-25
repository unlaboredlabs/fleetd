import { describe, expect, it } from "vitest";
import google from "../../fixtures/inline/google.json";
import type { ToolPreview } from "./contracts";
import { askSheet, firstOf, googleAsk, person, textStart, when, type AskLine, type GoogleAsk } from "./googleAsk";

const ask = (tool: string, input: unknown, more: Partial<ToolPreview> = {}) =>
  googleAsk({ server: "google", tool, action: "send", title: `Use ${tool} on google`, input: JSON.stringify(input, null, 2), provider: "composio", ...more });
const MAIL = { to: ["ana@example.com"], subject: "Lunch", body: "Tuesday?" };

describe("what a call through Google sends", () => {
  it("a mail: who gets it, its subject and its text, tags and line breaks as written", () => {
    expect(ask("gmail_send", { ...MAIL, cc: ["cy@example.com"], bcc: null, body: "<b>Hi</b> & bye\r\n\nSam" })).toEqual({
      kind: "mail",
      yes: "Send it",
      no: "Don't send",
      wants: "send an email",
      app: "Gmail",
      fields: [
        { label: "To", values: ["ana@example.com"] },
        { label: "Cc", values: ["cy@example.com"] },
        { label: "Subject", values: ["Lunch"] },
      ],
      text: { label: "Message", value: "<b>Hi</b> & bye\n\nSam" },
    });
  });

  it("a reply: the subject and the person it answers, or that they couldn't be looked up", () => {
    const reply = { thread_id: "19aa", to: ["ana@example.com"], body: "Yes" };
    const last = (about?: ToolPreview["about"]) => ask("gmail_reply", reply, about === undefined ? {} : { about })?.fields.at(-1);
    expect(last({ title: "Lunch", from: "Ana <ana@example.com>" })).toEqual({ label: "Replies to", values: ["Lunch"], from: "Ana <ana@example.com>" });
    expect(last({ title: "" })).toEqual({ label: "Replies to", values: ["(no subject)"], note: "Couldn't look up whom it's from" });
    expect(last()).toEqual({ label: "Replies to", values: [], note: "Couldn't look up which email" });
  });

  it("a saved draft: who it goes to and its text as looked up, or that it couldn't be", () => {
    const draft = (about?: ToolPreview["about"]) => ask("gmail_send_draft", { draft_id: "d1" }, about === undefined ? {} : { about }) as GoogleAsk;
    const known = draft({ title: "Re: Contract", to: ["Anna <anna@example.com>", "cy@example.com"], text: "Yes.\r\nSam" });
    expect(known).toMatchObject({
      kind: "mail",
      wants: "send a saved draft",
      yes: "Send it",
      fields: [
        { label: "To", values: ["Anna <anna@example.com>", "cy@example.com"] },
        { label: "Subject", values: ["Re: Contract"] },
      ],
      text: { label: "Message", value: "Yes.\nSam" },
    });
    expect(askSheet(known)).toEqual({ above: [{ word: "To", people: ["Anna <anna@example.com>", "cy@example.com"], large: true }], title: { text: "Re: Contract" }, lines: [] });
    expect(askSheet(draft())).toEqual({ above: [{ pieces: [{ own: "Couldn't read all of the draft. Open it in Gmail before you say yes.", as: "quiet" }] }], lines: [] });
    expect(ask("gmail_send_draft", { draft_id: "d1", to: ["x@example.com"] })).toBeUndefined();
  });

  it("an invitation: title, time, guests and the rest it was given", () => {
    const event = { title: "Lunch", start: "2026-02-03T12:30:00", end: "2026-02-03T13:30:00", timezone: "Europe/London", guests: ["ana@example.com"], meet: false };
    expect(ask("calendar_create_event", event)?.fields).toEqual([
      { label: "Title", values: ["Lunch"] },
      { label: "When", values: ["Tue 3 Feb 2026, 12:30–13:30 (Europe/London)"] },
      { label: "Guests", values: ["ana@example.com"] },
    ]);
    expect(ask("calendar_create_event", { ...event, meet: true, location: "Soho", calendar: "team@example.com", description: "Bring\nnotes" })).toMatchObject({
      fields: [{}, {}, {}, { label: "Where", values: ["Soho"] }, { label: "Video" }, { label: "Calendar", values: ["team@example.com"] }],
      text: { label: "Notes", value: "Bring\nnotes" },
    });
  });

  it("a changed event: which one, what changes, and what becomes of its guests", () => {
    const change = (more: object, about?: ToolPreview["about"]) => ask("calendar_update_event", { event_id: "e1", ...more }, about === undefined ? {} : { about });
    const GUESTS = { label: "Guests", values: [], note: "Not changed. Couldn't look up who is invited. Google tells them all." };
    expect(change({ title: "Late lunch", start: "2026-02-03T13:00", end: "2026-02-03T14:00", timezone: "Europe/London", guests: ["ana@example.com"], location: "Soho", description: "Bring\nnotes" }, { title: "Lunch" })).toMatchObject({
      kind: "change",
      wants: "change a calendar event",
      app: "Calendar",
      fields: [
        { label: "Event", values: ["Lunch"] },
        { label: "New title", values: ["Late lunch"] },
        { label: "New time", values: ["Tue 3 Feb 2026, 13:00–14:00 (Europe/London)"] },
        { label: "New place", values: ["Soho"] },
        { label: "Guests", values: ["ana@example.com"], note: "Anyone else is taken off" },
        { label: "Notes", values: [], note: "Replaced with this:" },
      ],
      text: { label: "New notes", value: "Bring\nnotes" },
    });
    expect(change({ title: "Late lunch" })?.fields).toEqual([{ label: "Event", values: [], note: "Couldn't look up which event" }, { label: "New title", values: ["Late lunch"] }, GUESTS]);
    // Guests that stay are told too: by address, and in words when not all of them could be looked up.
    const stay = (about: ToolPreview["about"]) => change({ title: "Late lunch" }, about)?.fields.at(-1);
    const two = ["ana@example.com", "bo@example.com"];
    expect(stay({ title: "Lunch", guests: two })).toEqual({ label: "Guests", values: two, note: "Not changed. Google tells them." });
    expect(stay({ title: "Lunch", guests: two, moreGuests: true })).toEqual({ label: "Guests", values: two, note: "Not changed. Google tells them, and others it doesn't name." });
    expect(stay({ title: "Lunch", guests: [] })).toEqual({ label: "Guests", values: [], note: "Not changed. Google lists none." });
    expect(stay({ title: "Lunch", moreGuests: true })).toEqual(GUESTS);
    expect(change({ guests: ["cy@example.com"] }, { title: "Lunch", guests: two })?.fields[1]).toEqual({ label: "Guests", values: ["cy@example.com"], note: "Anyone else is taken off" });
    expect(change({ guests: [] }, { title: "" })?.fields).toEqual([{ label: "Event", values: ["(no title)"] }, { label: "Guests", values: [], note: "Everyone is taken off" }]);
    // One end alone, whole days as Google takes them, a time zone alone, and texts taken off.
    const second = (more: object) => change(more, { title: "Lunch" })?.fields[1];
    expect(second({ start: "2026-02-03T13:00:00", timezone: "Europe/London" })).toEqual({ label: "New start", values: ["Tue 3 Feb 2026, 13:00 (Europe/London)"] });
    expect(second({ end: "2026-02-03T14:00:00", timezone: "Europe/London" })).toEqual({ label: "New end", values: ["Tue 3 Feb 2026, 14:00 (Europe/London)"] });
    expect(second({ start: "2026-02-03" })).toEqual({ label: "New start", values: ["Tue 3 Feb 2026"] });
    expect(second({ end: "2026-02-03" })).toEqual({ label: "New end", values: ["Mon 2 Feb 2026"] });
    expect(second({ timezone: "Europe/Paris", guests: [] })).toEqual({ label: "New time zone", values: ["Europe/Paris"] });
    expect(change({ title: "", location: "", description: "" }, { title: "Lunch" })).toMatchObject({
      fields: [{}, { label: "New title", note: "Removed" }, { label: "New place", note: "Removed" }, GUESTS, { label: "Notes", note: "Removed" }],
    });
  });

  it("a share: the file or folder, with whom and with which right", () => {
    const share = { file_id: "1Bxi", with: "ana@example.com", role: "commenter" };
    expect(ask("drive_share", share, { about: { title: "Q3 plan" } })).toMatchObject({
      wants: "share a file",
      fields: [{ label: "File", values: ["Q3 plan"] }, { label: "With", values: ["ana@example.com"] }, { label: "Access", values: ["Can comment"] }],
    });
    expect(ask("drive_share", share, { about: { title: "Plans", folder: true } })).toMatchObject({ wants: "share a folder", fields: [{ label: "Folder", values: ["Plans"] }, {}, {}] });
    expect(ask("drive_share", share)?.fields[0]).toEqual({ label: "File", values: ["1Bxi"], note: "Couldn't look up its name" });
  });

  it("what it can't read whole shows as any connection's: never a card with a part missing", () => {
    for (const input of [
      { ...MAIL, attachment: "salaries.pdf" },
      { ...MAIL, to: "ana@example.com" },
      { ...MAIL, to: ["ana@example.com", 7] },
      { ...MAIL, to: [] },
      { to: ["ana@example.com"], body: "x" },
      { server: "google", tool: "gmail_send", arguments: MAIL },
      [MAIL],
      null,
    ]) {
      expect(ask("gmail_send", input), JSON.stringify(input)).toBeUndefined();
    }
    expect(ask("drive_share", { file_id: "1", with: "a@example.com", role: "owner" })).toBeUndefined();
    expect(ask("drive_share", { file_id: "1", with: "a@example.com", role: "toString" })).toBeUndefined();
    expect(ask("gmail_send", MAIL, { input: "{" })).toBeUndefined();
    // Another connection's, by whatever name, and one from a hub that doesn't say whose it is.
    expect(googleAsk({ server: "google", tool: "gmail_send", action: "send", title: "Use gmail_send on google", input: JSON.stringify(MAIL) })).toBeUndefined();
    expect(ask("calendar_update_event", { event_id: "e1" })).toBeUndefined();
    expect(ask("calendar_update_event", { event_id: "e1", timezone: null, calendar: "team@example.com" })).toBeUndefined();
    for (const tool of ["calendar_delete_event", "toString", "__proto__"]) expect(ask(tool, {})).toBeUndefined();
  });

  it("reads every card of the fixture", () => {
    for (const i of google.items) expect(googleAsk(i.permission.preview as ToolPreview), i.requestId).toBeDefined();
  });
});

describe("an event's time, as its own clock says it", () => {
  it.each([
    ["2026-02-03T12:30", "2026-02-03T13:30:00", "Tue 3 Feb 2026, 12:30–13:30"],
    ["2026-02-03T22:00:00", "2026-02-04T01:00:30", "Tue 3 Feb 2026, 22:00 – Wed 4 Feb 2026, 01:00:30"],
    // The day after the last is what Google takes.
    ["2026-02-03", "2026-02-04", "Tue 3 Feb 2026, all day"],
    ["2026-02-27", "2026-03-02", "Fri 27 Feb 2026 – Sun 1 Mar 2026, all day"],
    // Shown as sent: no such day, an end before its start, a day with a time, not a time.
    ["2026-02-30", "2026-03-02", "2026-02-30 – 2026-03-02"],
    ["2026-02-03T12:30:00", "2026-02-03T11:30:00", "2026-02-03T12:30:00 – 2026-02-03T11:30:00"],
    ["2026-02-03", "2026-02-04T10:00:00", "2026-02-03 – 2026-02-04T10:00:00"],
    ["tomorrow", "later", "tomorrow – later"],
  ])("%s to %s", (start, end, said) => expect(when(start, end)).toBe(said));
});

describe("what is too long for a card", () => {
  it("starts as it goes on, and ends where a line or a word does", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `Line ${String(i)}`).join("\n");
    expect(textStart(lines)).toBe("Line 0\nLine 1\nLine 2\nLine 3\nLine 4\nLine 5");
    const words = "word ".repeat(400);
    const start = textStart(words) ?? "";
    expect(words.startsWith(`${start} `)).toBe(true);
    expect(start.length).toBeLessThanOrEqual(500);
    // One word with no end, cut between whole characters.
    expect(textStart("🌱".repeat(600))).toMatch(/^(🌱)+$/u);
    expect(textStart("Short\n\nenough")).toBeUndefined();
    expect(textStart("x\n".repeat(7))).toBeUndefined();
  });

  it("a long list shows its first five", () => {
    const n = (k: number) => Array.from({ length: k }, (_, i) => `p${String(i)}@example.com`);
    expect(firstOf(n(6))).toHaveLength(6);
    expect(firstOf(n(7))).toEqual(n(5));
  });
});

/** A line as it reads, old words in ~~. */
const reads = (l: AskLine): string => {
  const people = (l.people ?? []).join(", ");
  return [l.word === undefined ? "" : `${l.word} `, l.old === true ? `~~${people}~~` : people, ...(l.pieces ?? []).map((p) => (p.as === "old" ? `~~${p.text ?? ""}~~` : (p.text ?? p.own)))].join("");
};
const card = (tool: string, input: unknown, more: Partial<ToolPreview> = {}) => {
  const sheet = askSheet(ask(tool, input, more) as GoogleAsk);
  return { ...sheet, above: sheet.above.map(reads), lines: sheet.lines.map(reads) };
};

describe("what its card says", () => {
  const about = { title: "Lunch", start: "2026-02-03T12:30:00", end: "2026-02-03T13:30:00", timezone: "Europe/London", location: "Dishoom", guests: ["ana@example.com", "bo@example.com"] };
  const change = (input: object, was = about) => card("calendar_update_event", { event_id: "e1", ...input }, { about: was });

  it("every fact of a call is on it", () => {
    for (const i of google.items) {
      const a = googleAsk(i.permission.preview as ToolPreview) as GoogleAsk;
      const sheet = askSheet(a);
      const all = [...[...sheet.above, ...sheet.lines].map(reads), sheet.title?.text, sheet.day === undefined ? "" : `${sheet.day.weekday} ${sheet.day.day} ${sheet.day.month}`].join("\n").replaceAll("\u00a0", " ").toLowerCase();
      for (const f of a.fields) {
        // A time is on its day's tile and on its line.
        const facts = /When|New time|New start|New end/u.test(f.label) ? [...f.values.flatMap((v) => v.split(/, | \(|\)/u))] : [...f.values, f.from ?? ""];
        for (const v of facts) expect(all, `${i.requestId} ${f.label}`).toContain(v.toLowerCase());
      }
    }
  });

  it("a mail: who gets it first, then its subject; a reply, the mail it answers", () => {
    expect(card("gmail_send", { ...MAIL, bcc: ["cy@example.com"] })).toEqual({ above: ["To ana@example.com", "Bcc cy@example.com"], title: { text: "Lunch" }, lines: [] });
    const reply = { thread_id: "19aa", to: ["ana@example.com"], body: "Yes" };
    expect(card("gmail_reply", reply, { about: { title: "Lunch", from: "Ana <ana@example.com>" } }).above[1]).toBe("Replies to Lunch from Ana <ana@example.com>");
    expect(card("gmail_reply", reply, { account: "me@example.com", about: { title: "Lunch", from: "me@example.com" } }).above).toEqual(["To ana@example.com", "Replies to Lunch from me@example.com"]);
    expect(card("gmail_reply", reply, { about: { title: "" } }).above[1]).toBe("Replies to (no subject). Couldn't look up whom it's from");
    expect(card("gmail_reply", reply).above[1]).toBe("Couldn't look up which email");
  });

  it("an event: its day on the tile, and the rest of its time beside it", () => {
    const event = { title: "Lunch", start: "2026-02-03T12:30:00", end: "2026-02-03T13:30:00", timezone: "Europe/London", guests: ["ana@example.com"] };
    expect(card("calendar_create_event", event)).toEqual({ above: [], day: { weekday: "Tue", day: "3", month: "Feb 2026" }, title: { text: "Lunch" }, lines: ["12:30–13:30 Europe/London", "With ana@example.com"] });
    expect(card("calendar_create_event", { ...event, start: "2026-02-03", end: "2026-02-04", timezone: null }).lines[0]).toBe("All day");
    expect(card("calendar_create_event", { ...event, start: "2026-02-27", end: "2026-03-03", timezone: null }).lines[0]).toBe("Fri 27 Feb 2026 – Mon 2 Mar 2026, all day");
    // What can't be read as a day has no tile, and shows as sent.
    expect(card("calendar_create_event", { ...event, start: "tomorrow" })).toMatchObject({ lines: ["tomorrow – 2026-02-03T13:30:00 Europe/London", "With ana@example.com"] });
    expect(card("calendar_create_event", { ...event, start: "tomorrow" }).day).toBeUndefined();
  });

  it("a changed event: what it was, struck, beside what it becomes, and what stays", () => {
    expect(change({ start: "2026-02-05T18:30:00", end: "2026-02-05T19:30:00", timezone: "Europe/London" })).toMatchObject({
      oldDay: "Tue 3 Feb",
      day: { day: "5" },
      title: { text: "Lunch" },
      lines: ["~~12:30–13:30~~ 18:30–19:30 Europe/London", "Dishoom", "With ana@example.com, bo@example.com", "Not changed. Google tells them."],
    });
    // Moving only the end keeps the start.
    expect(change({ end: "2026-02-03T14:00:00" }).lines[0]).toBe("~~12:30–13:30~~ 12:30–14:00 Europe/London");
    expect(change({ start: "2027-02-03T12:30:00", end: "2027-02-03T13:30:00" }).oldDay).toBe("Tue 3 Feb 2026");
    expect(change({ title: "Late lunch", location: "", guests: ["ana@example.com", "cy@example.com"] })).toMatchObject({
      above: ["~~Lunch~~"],
      title: { text: "Late lunch" },
      lines: ["12:30–13:30 Europe/London", "~~Dishoom~~ Removed", "With ana@example.com, cy@example.com", "Takes off ~~bo@example.com~~ and anyone else"],
    });
    // Given as it is already: nothing is struck.
    expect(change({ title: "Lunch", location: "Dishoom", guests: [] })).toMatchObject({ above: [], title: { text: "Lunch" }, lines: ["12:30–13:30 Europe/London", "Dishoom", "Takes off ~~ana@example.com, bo@example.com~~ and anyone else"] });
  });

  it("moving only the start keeps the duration, even across midnight and on whole days", () => {
    const timezone = "Europe/London";
    expect(change({ start: "2026-02-03T10:30", timezone }, { ...about, start: "2026-02-03T10:00:00", end: "2026-02-03T11:00:00" }).lines[0]).toBe("~~10:00–11:00~~ 10:30–11:30 Europe/London");
    const tokyo = "Asia/Tokyo";
    expect(change({ start: "2026-02-03T23:30", timezone: tokyo }, { ...about, timezone: tokyo }).lines[0]).toBe("~~12:30–13:30~~ Tue 3 Feb 2026, 23:30 – Wed 4 Feb 2026, 00:30 Asia/Tokyo");
    const days = { title: "Away", start: "2026-02-03", end: "2026-02-05" };
    expect(card("calendar_update_event", { event_id: "e1", start: "2026-02-28" }, { about: days }).lines[0]).toBe("~~Tue 3 Feb 2026 – Wed 4 Feb 2026, all day~~ Sat 28 Feb 2026 – Sun 1 Mar 2026, all day");
  });

  it("counts elapsed time across a clock change, leaving out an end it can't know", () => {
    const timezone = "Europe/London";
    expect(change({ start: "2026-03-29T00:30", timezone }).lines[0]).toBe("~~12:30–13:30~~ 00:30–02:30 Europe/London");
    expect(change({ start: "2026-02-03T10:30", timezone }, { ...about, start: "2026-03-29T00:30:00", end: "2026-03-29T02:30:00" }).lines[0]).toBe("~~00:30–02:30~~ 10:30–11:30 Europe/London");
    // The local time occurs twice on this day.
    expect(change({ start: "2026-10-25T01:30", timezone }).lines[0]).toContain("Starts Sun 25 Oct 2026, 01:30 Europe/London");
    const handover = { ...about, start: "2027-10-31T01:30:00", end: "2027-10-31T02:30:00" };
    expect(change({ start: "2027-10-29T10:00", timezone }, handover).lines[0]).toBe("~~Sun 31 Oct 2027, 01:30–02:30~~ Starts Fri 29 Oct 2027, 10:00 Europe/London");
    expect(card("calendar_update_event", { event_id: "e1", start: "2026-02-03T10:30", timezone }, { about: { title: "Lunch" } }).lines[0]).toBe("Starts Tue 3 Feb 2026, 10:30 Europe/London");
  });

  it("a changed event nothing was found of says so", () => {
    expect(card("calendar_update_event", { event_id: "e1", title: "Late lunch", start: "2026-02-03T13:00:00", location: "" })).toEqual({
      above: [],
      title: { text: "Late lunch" },
      lines: ["New title. Couldn't look up which event", "Starts Tue 3 Feb 2026, 13:00", "Place removed", "Guests not changed. Couldn't look up who is invited. Google tells them all."],
    });
  });

  it("a share: the file, who gets it and what they can do", () => {
    expect(card("drive_share", { file_id: "1Bxi", with: "ana@example.com", role: "writer" }, { about: { title: "Q3 plan" } })).toEqual({ above: [], title: { text: "Q3 plan" }, lines: ["Gives access to ana@example.com, who can\u00a0edit"] });
    expect(card("drive_share", { file_id: "1Bxi", with: "ana@example.com", role: "reader" })).toMatchObject({ title: { text: "1Bxi", as: "id" }, lines: ["Couldn't look up its name", "Gives access to ana@example.com, who can\u00a0view"] });
  });

  it("names a person apart from the address, and only one that is written so", () => {
    expect(person("Ana Ruiz <ana@example.com>")).toEqual({ name: "Ana Ruiz", address: "ana@example.com" });
    expect(person('"Ruiz, Ana" <ana@example.com>')).toEqual({ name: "Ruiz, Ana", address: "ana@example.com" });
    for (const text of ["ana@example.com", "<ana@example.com>", "Ana <a@example.com>, Bo <b@example.com>", "Ana <a b>"]) expect(person(text)).toEqual({ address: text });
  });
});
