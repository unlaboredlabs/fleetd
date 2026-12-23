import { describe, expect, it } from "vitest";
import google from "../../fixtures/inline/google.json";
import type { ToolPreview } from "./contracts";
import { firstOf, googleAsk, textStart, when } from "./googleAsk";

const ask = (tool: string, input: unknown, more: Partial<ToolPreview> = {}) =>
  googleAsk({ server: "google", tool, action: "send", title: `Use ${tool} on google`, input: JSON.stringify(input, null, 2), provider: "composio", ...more });
const MAIL = { to: ["ana@example.com"], subject: "Lunch", body: "Tuesday?" };

describe("what a call through Google sends", () => {
  it("a mail: who gets it, its subject and its text, tags and line breaks as written", () => {
    expect(ask("gmail_send", { ...MAIL, cc: ["cy@example.com"], bcc: null, body: "<b>Hi</b> & bye\r\n\nSam" })).toEqual({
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
    expect(change({ title: "Late lunch", start: "2026-02-03T13:00", end: "2026-02-03T14:00", timezone: "Europe/London", guests: ["ana@example.com"], location: "Soho", description: "Bring\nnotes" }, { title: "Lunch" })).toEqual({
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
