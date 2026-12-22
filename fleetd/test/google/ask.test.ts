// What an approval card shows of a Google call (the apps' shared/googleAsk.ts) against what the service is sent for
// the same input (tools.ts): the same people, words, time, file and right, whatever is in them.
import { expect, test } from "bun:test";
import fc from "fast-check";
import { googleAsk, textStart, type GoogleAsk } from "../../../app/desktop/src/shared/googleAsk.ts";
import { googleCall, googleAction } from "../../src/hub/google/tools.ts";
import { preview } from "../../src/hub/integrations/policy.ts";

type Args = Record<string, unknown>;
/** The card of a call and what goes out for it. */
const both = (tool: string, args: Args): { card: GoogleAsk; sent: Args } => {
  const call = googleCall(tool, args);
  const shown = preview("google", tool, googleAction(tool, args) as "send" | "share", args);
  const card = shown === undefined ? undefined : googleAsk(shown);
  if (!call.ok || card === undefined) throw new Error(call.ok ? "no card" : call.message);
  return { card, sent: call.arguments };
};
const field = (card: GoogleAsk, label: string): readonly string[] => card.fields.find((f) => f.label === label)?.values ?? [];
/** A mail's text as its reader sees it: Gmail draws the HTML it is sent as. */
const read = (body: unknown, html: unknown): string => {
  const text = String(body);
  if (html !== true) return text;
  const inner = /^<div[^>]*>([\s\S]*)<\/div>$/.exec(text)?.[1] ?? "";
  return inner.replaceAll("<br>", "\n").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
};
/** Every way to break a line as one; on the card a \r alone is a mark. */
const breaks = (text: string) => text.replace(/\r\n?/g, "\n");
const marks = (shown: string | undefined) => (shown ?? "").replaceAll("\r", "\n");

const nasty = fc.constantFrom("<b>", "</div>", "<br>", "&amp;", "&", "\"", "'", "\\", "\u202e", "\u200b", "🌱", "é", " ", "a", "Hello", "constructor");
const words = (extra: string[] = []) => fc.array(extra.length === 0 ? nasty : fc.oneof(nasty, fc.constantFrom(...extra)), { minLength: 1, maxLength: 300 }).map((x) => x.join("")).filter((x) => x.trim() !== "");
const line = words();
const text = words(["\n", "\n\n", "\r\n", "\r", "\t"]);
const people = (minLength: number) => fc.array(line, { minLength, maxLength: 50 });
const left = <T>(a: fc.Arbitrary<T>) => fc.option(a, { nil: null });
const RUNS = { numRuns: 150 };

test("a mail's card shows everyone it goes to, its subject and its whole text", () => {
  fc.assert(
    fc.property(people(1), left(people(0)), left(people(0)), line, text, (to, cc, bcc, subject, body) => {
      const { card, sent } = both("gmail_send", { to, cc, bcc, subject, body });
      expect(field(card, "To")).toEqual([sent.recipient_email as string, ...((sent.extra_recipients as string[] | undefined) ?? [])]);
      expect(field(card, "Cc")).toEqual((sent.cc as string[] | undefined) ?? []);
      expect(field(card, "Bcc")).toEqual((sent.bcc as string[] | undefined) ?? []);
      expect(field(card, "Subject")).toEqual([sent.subject as string]);
      expect(marks(card.text?.value)).toBe(breaks(read(sent.body, sent.is_html)));
    }),
    RUNS,
  );
});

test("a reply's card shows the same people and text as go out", () => {
  fc.assert(
    fc.property(people(1), left(people(0)), text, (to, cc, body) => {
      const { card, sent } = both("gmail_reply", { thread_id: "19aa", to, cc, body });
      expect(field(card, "To")).toEqual([sent.recipient_email as string, ...((sent.extra_recipients as string[] | undefined) ?? [])]);
      expect(field(card, "Cc")).toEqual((sent.cc as string[] | undefined) ?? []);
      expect(marks(card.text?.value)).toBe(breaks(read(sent.message_body, sent.is_html)));
    }),
    RUNS,
  );
});

test("an invitation's card shows its title, guests, place and notes as they go out", () => {
  fc.assert(
    fc.property(line, people(1), left(line), left(text), fc.boolean(), (title, guests, location, description, meet) => {
      const { card, sent } = both("calendar_create_event", { title, start: "2026-02-03T12:30", end: "2026-02-03T13:30:00", timezone: "Europe/London", guests, location, description, meet });
      expect(field(card, "Title")).toEqual([sent.summary as string]);
      expect(field(card, "When")).toEqual(["Tue 3 Feb 2026, 12:30–13:30 (Europe/London)"]);
      expect([sent.start_datetime, sent.end_datetime, sent.timezone]).toEqual(["2026-02-03T12:30:00", "2026-02-03T13:30:00", "Europe/London"]);
      expect(field(card, "Guests")).toEqual(sent.attendees as string[]);
      expect(field(card, "Where")).toEqual(sent.location === undefined ? [] : [sent.location as string]);
      expect(field(card, "Video").length > 0).toBe(sent.create_meeting_room as boolean);
      expect(card.text?.value).toBe((sent.description as string | undefined)?.replace(/\r\n/g, "\n"));
    }),
    RUNS,
  );
});

test("a share's card shows with whom, the right and the note as they go out", () => {
  const says = { reader: "Can view", commenter: "Can comment", writer: "Can edit" };
  fc.assert(
    fc.property(line, fc.constantFrom("reader", "commenter", "writer"), left(text), (who, role, message) => {
      const { card, sent } = both("drive_share", { file_id: "1Bxi", with: who, role, message });
      expect(field(card, "File")).toEqual([sent.file_id as string]);
      expect(field(card, "With")).toEqual([sent.email_address as string]);
      expect(field(card, "Access")).toEqual([says[sent.role as keyof typeof says]]);
      expect(card.text?.value).toBe((sent.email_message as string | undefined)?.replace(/\r\n/g, "\n"));
    }),
    RUNS,
  );
});

test("a cut text is the start of what goes out, nothing else", () => {
  fc.assert(
    fc.property(text, (body) => {
      const start = textStart(body);
      if (start !== undefined) expect(body.startsWith(start)).toBe(true);
    }),
    RUNS,
  );
});

test("any call the service would be sent has a card that reads it whole", () => {
  for (const [tool, args] of [
    ["gmail_send", { to: ["a@example.com"], subject: "S", body: "B" }],
    ["gmail_reply", { thread_id: "1", to: ["a@example.com"], body: "B" }],
    ["calendar_create_event", { title: "T", start: "2026-02-03", end: "2026-02-04", guests: ["a@example.com"] }],
    ["drive_share", { file_id: "https://drive.google.com/file/d/1Bxi/view", with: "a@example.com", role: "reader" }],
  ] as const) {
    expect(both(tool, args).card.fields.length).toBeGreaterThan(1);
  }
});
