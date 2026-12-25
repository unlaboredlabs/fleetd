import { expect, test } from "bun:test";
import { GOOGLE_SLUGS, GOOGLE_TOOLS, googleAction, googleAsks, googleCall, googleFile, googleResult, grantKey, RESULT_MAX } from "../../src/hub/google/tools.ts";

const sent = (name: string, args: unknown): Record<string, unknown> => {
  const c = googleCall(name, args);
  if (!c.ok) throw new Error(c.message);
  return { slug: c.slug.replace("GOOGLESUPER_", ""), ...c.arguments };
};
const refused = (name: string, args: unknown) => {
  const c = googleCall(name, args);
  return c.ok ? "ran" : c.message;
};

test("the list covers the five apps, stays small and holds nothing that deletes mail or files", () => {
  expect(GOOGLE_TOOLS.map((t) => t.name)).toEqual([
    "gmail_search", "gmail_thread", "gmail_draft", "gmail_send", "gmail_reply",
    "gmail_send_draft",
    "calendar_events", "calendar_create_event", "calendar_update_event", "calendar_delete_event",
    "drive_search", "drive_read", "drive_share",
    "docs_read", "docs_create", "docs_edit",
    "sheets_read", "sheets_create", "sheets_write", "sheets_append",
  ]);
  // About 4,000 tokens in an agent's context, all of it.
  expect(JSON.stringify(GOOGLE_TOOLS).length).toBeLessThan(16_000);
  expect(GOOGLE_SLUGS.filter((s) => /DELETE|TRASH|REMOVE/.test(s))).toEqual(["GOOGLESUPER_DELETE_EVENT"]);
  expect(GOOGLE_SLUGS.length).toBe(23);
});

test("a tool that isn't on the list is refused, the service's own names and object keys included", () => {
  for (const name of ["gmail_delete", "GOOGLESUPER_DELETE_MESSAGE", "GOOGLESUPER_BATCH_DELETE_MESSAGES", "DELETE_THREAD", "__proto__", "constructor", "toString", ""]) {
    expect(refused(name, {})).toContain("has no tool");
    expect(googleAction(name, {})).toBeUndefined();
  }
});

test("sending, inviting, sharing and deleting ask; reading and the person's own drafts and files don't", () => {
  const asks = (name: string, args: unknown = {}) => googleAsks(googleAction(name, args) ?? "read");
  expect(GOOGLE_TOOLS.filter((t) => asks(t.name)).map((t) => t.name)).toEqual(["gmail_send", "gmail_reply", "gmail_send_draft", "calendar_update_event", "calendar_delete_event", "drive_share"]);
  expect(asks("calendar_create_event", { guests: ["a@example.com"] })).toBe(true);
  expect(asks("calendar_create_event", { guests: [] })).toBe(false);
  expect(GOOGLE_TOOLS.filter((t) => t.annotations.readOnlyHint).map((t) => t.name)).toEqual(["gmail_search", "gmail_thread", "calendar_events", "drive_search", "drive_read", "docs_read", "sheets_read"]);
});

test("a mail goes out with only the fields named, one line each where Gmail takes one", () => {
  expect(sent("gmail_draft", { thread_id: "t1", to: ["a@example.com"], body: "One\nTwo" })).toEqual({
    slug: "CREATE_EMAIL_DRAFT", thread_id: "t1", recipient_email: "a@example.com", body: "One\nTwo", is_html: false,
  });
  expect(sent("gmail_send", { to: ["a@example.com", "b@example.com"], cc: null, subject: "Hi", body: "One\nTwo" })).toEqual({
    slug: "SEND_EMAIL", recipient_email: "a@example.com", extra_recipients: ["b@example.com"], subject: "Hi", body: "One\nTwo", is_html: false,
  });
  expect(sent("gmail_reply", { thread_id: "t1", to: ["a@example.com"], body: "Ok" })).toEqual({ slug: "REPLY_TO_THREAD", thread_id: "t1", recipient_email: "a@example.com", message_body: "Ok", is_html: false });
  expect(refused("gmail_send", { to: ["a@example.com\r\nBcc: x@example.com"], subject: "Hi", body: "x" })).toBe("to is a list of texts.");
  expect(refused("gmail_send", { to: ["a@example.com"], subject: "Hi\nBcc: x@example.com", body: "x" })).toBe("subject is one line of text.");
  expect(refused("gmail_send", { to: [], subject: "Hi", body: "x" })).toBe("to is empty.");
  expect(refused("gmail_send", { to: ["a@example.com"], body: "x" })).toBe("subject is missing: Its subject.");
  expect(refused("gmail_send", { to: ["a@example.com"], subject: "Hi", body: "x", from_email: "z@example.com" })).toBe('There is no argument "from_email".');
});

test("thread and search read Composio's HTML draft and sent reply without the trailing quote", () => {
  const quote = '<div class="gmail_quote">\n<div class="gmail_attr">On Tuesday, Ann &lt;<a href="mailto:a@example.com">Ann</a>&gt; wrote:<br></div>\n'
    + '<blockquote class="gmail_quote" style="margin:0"><div dir="ltr">Earlier mail<br/></div></blockquote>\n</div>';
  const plain = 'Keep <br> &lt; and <div class="gmail_quote">example</div>';
  const below = "See below" + quote + "\nMy answer is below.";
  const messages = [
    { labelIds: ["DRAFT"], messageText: "One<br/>1 &lt; 2 &amp; &lt;b&gt;not bold&lt;/b&gt;.<br/><br/>Four.\n" + quote },
    { labelIds: ["SENT"], messageText: "One<br>1 < 2 & 3 > 2.<br><br>Four.\n" + quote.replaceAll("\n", "") },
    { messageText: "Answers below:" + quote + "Friday at noon." + quote },
    { messageText: plain }, { messageText: below },
  ];
  for (const name of ["gmail_thread", "gmail_search"]) {
    expect(JSON.parse(googleResult(name, { messages })).mails).toEqual([
      { labels: ["DRAFT"], text: "One\n1 < 2 & <b>not bold</b>.\n\nFour." },
      { labels: ["SENT"], text: "One\n1 < 2 & 3 > 2.\n\nFour." },
      { text: "Answers below:\nFriday at noon." },
      { text: plain }, { text: below },
    ]);
  }
});

test("literal tags and entities in new mail and replies are escaped once, with line breaks kept", () => {
  const mail = { to: ["a@example.com"], body: "1 < 2 & 3\r\n\n  <b>Hi</b> &lt;\rIt's \"<br>\"" };
  const html = '<div style="white-space:pre-wrap">1 &lt; 2 &amp; 3<br><br>  &lt;b&gt;Hi&lt;/b&gt; &amp;lt;<br>It&#x27;s &quot;&lt;br&gt;&quot;</div>';
  const args = { recipient_email: "a@example.com", is_html: true };
  const reply = { ...mail, thread_id: "t1" };
  const draft = { slug: "CREATE_EMAIL_DRAFT", ...args, thread_id: "t1", body: html };
  expect(sent("gmail_draft", reply)).toEqual(draft);
  // A subject would start a new thread even with thread_id.
  expect(sent("gmail_draft", { ...reply, subject: "Re: Hi" })).toEqual(draft);
  expect(sent("gmail_reply", reply)).toEqual({ slug: "REPLY_TO_THREAD", ...args, thread_id: "t1", message_body: html });
  expect(sent("gmail_draft", { ...mail, subject: "Hi" })).toEqual({ slug: "CREATE_EMAIL_DRAFT", ...args, subject: "Hi", body: html });
  expect(sent("gmail_send", { ...mail, subject: "Hi" })).toEqual({ slug: "SEND_EMAIL", ...args, subject: "Hi", body: html });
  expect(JSON.parse(googleResult("gmail_thread", { messages: [{ messageText: html }] })).mails).toEqual([
    { text: "1 < 2 & 3\n\n  <b>Hi</b> &lt;\nIt's \"<br>\"" },
  ]);
});

test("an event keeps its own time zone, whole days, and mails only guests", () => {
  expect(sent("calendar_create_event", { title: "Plan", start: "2026-01-31T09:00", end: "2026-01-31T10:00:00", timezone: "Europe/London" })).toEqual({
    slug: "CREATE_EVENT", calendar_id: "primary", summary: "Plan", start_datetime: "2026-01-31T09:00:00", end_datetime: "2026-01-31T10:00:00", timezone: "Europe/London",
    send_updates: "none", create_meeting_room: false, exclude_organizer: true,
  });
  expect(sent("calendar_create_event", { title: "Off", start: "2026-01-31", end: "2026-02-01", guests: ["a@example.com"], meet: true })).toEqual({
    slug: "CREATE_EVENT", calendar_id: "primary", summary: "Off", start_date: "2026-01-31", end_date: "2026-02-01", attendees: ["a@example.com"], send_updates: "all", create_meeting_room: true, exclude_organizer: true,
  });
  expect(refused("calendar_create_event", { title: "Plan", start: "2026-01-31T09:00:00", end: "2026-01-31T10:00:00" })).toBe("A time needs its timezone, like Europe/London.");
  expect(refused("calendar_create_event", { title: "Plan", start: "2026-01-31T09:00:00Z", end: "2026-01-31T10:00:00Z" })).toContain("with no offset");
  expect(refused("calendar_create_event", { title: "Plan", start: "2026-01-31", end: "2026-01-31T10:00:00", timezone: "UTC" })).toBe("start and end are both times or both days.");
  expect(refused("calendar_update_event", { event_id: "e1" })).toBe("Say what to change.");
  // No guests named leaves them; an empty list removes them all.
  expect(sent("calendar_update_event", { event_id: "e1", title: "Private" })).toEqual({ slug: "PATCH_EVENT", calendar_id: "primary", event_id: "e1", summary: "Private", send_updates: "all" });
  expect(sent("calendar_update_event", { event_id: "e1", guests: [] })).toEqual({ slug: "PATCH_EVENT", calendar_id: "primary", event_id: "e1", attendees: [], send_updates: "all" });
  expect(refused("calendar_events", { from: "today", until: "tomorrow" })).toContain("times with an offset");
});

test("Drive, Docs and Sheets take a link where they take an id", () => {
  expect(sent("docs_read", { document: "https://docs.google.com/document/d/abc_-1/edit#heading=h" })).toMatchObject({ document_id: "abc_-1" });
  expect(sent("sheets_read", { sheet: "s1", ranges: ["Plan!A1:B2"] })).toEqual({ slug: "BATCH_GET", spreadsheet_id: "s1", ranges: ["Plan!A1:B2"] });
  expect(sent("drive_read", { file_id: "f1", type: "application/vnd.google-apps.document" })).toEqual({ slug: "DOWNLOAD_FILE", fileId: "f1", mime_type: "text/markdown" });
  expect(sent("drive_read", { file_id: "f1", type: "text/csv" })).toEqual({ slug: "DOWNLOAD_FILE", fileId: "f1" });
  expect(refused("drive_read", { file_id: "f1", type: "image/png" })).toContain("can't read text out of image/png");
  expect(sent("drive_share", { file_id: "f1", with: "a@example.com", role: "reader" })).toEqual({ slug: "CREATE_PERMISSION", file_id: "f1", type: "user", email_address: "a@example.com", role: "reader", supports_all_drives: true });
  expect(refused("drive_share", { file_id: "f1", with: "a@example.com", role: "owner" })).toBe("role is one of reader, commenter, writer.");
  expect(sent("docs_edit", { document: "d1", find: "old", replace: "" })).toEqual({ slug: "REPLACE_ALL_TEXT", document_id: "d1", find_text: "old", replace_text: "", match_case: true });
  expect(sent("docs_edit", { document: "d1", append: "# More" })).toEqual({ slug: "UPDATE_DOCUMENT_SECTION_MARKDOWN", document_id: "d1", markdown_text: "# More" });
  expect(refused("docs_edit", { document: "d1", append: "x", find: "y", replace: "z" })).toContain("one change a call");
  expect(refused("docs_edit", { document: "d1", replace: "z" })).toBe("Give find and replace, or append.");
  expect(refused("sheets_write", { sheet: "s1", range: "A1", rows: [["a", { b: 1 }]] })).toContain("list of rows");
});

test("an answer keeps what a bot needs and drops the rest, within its size", () => {
  const mails = JSON.parse(googleResult("gmail_search", {
    messages: [{ messageId: "m1", threadId: "t1", sender: "Ann <ann@example.com>", subject: "Hi", messageText: ` ${"x".repeat(5_000)}`, attachmentList: [{ filename: "a.pdf" }], payload: { headers: ["big"] } }],
    resultSizeEstimate: 9,
    nextPageToken: "p2",
  })) as { mails: { text: string }[]; next_page: string };
  expect(mails.next_page).toBe("p2");
  expect(mails.mails[0]).toEqual({ thread_id: "t1", message_id: "m1", from: "Ann <ann@example.com>", subject: "Hi", attachments: ["a.pdf"], text: `${"x".repeat(4_000)}\n[Cut here: 1000 more characters]` } as never);
  const files = googleResult("drive_search", { files: [{ id: "1", name: "Plan", mimeType: "text/plain", trashed: false }, { id: "2", name: "Old", trashed: true }] });
  expect(JSON.parse(files)).toEqual({ files: [{ file_id: "1", name: "Plan", type: "text/plain" }] });
  expect(googleResult("docs_read", { title: "T", plain_text: "y".repeat(200_000) }).length).toBeLessThan(RESULT_MAX + 100);
  // A download's link opens with no key: it never shows in the answer.
  const data = { downloaded_file_content: { name: "a.txt", mimetype: "text/plain", s3url: "https://files.example/a?sig=1" } };
  expect(googleFile("drive_read", data)).toBe("https://files.example/a?sig=1");
  expect(googleResult("drive_read", data)).toBe("{}");
  expect(googleResult("drive_read", data, "﻿hello")).toBe("hello");
  expect(googleFile("gmail_search", data)).toBeUndefined();
});

test("find and replace says how many places it changed, none included, and says so when the answer doesn't", () => {
  const change = { document: "d1", find: "old", replace: "new" };
  const said = (data: unknown, args: unknown = change) => JSON.parse(googleResult("docs_edit", data, undefined, args)) as unknown;
  // The service's own words for its answer: `replies[0].replace_all_text.occurrences_changed`, which "may be missing/null or 0".
  const answer = (replace_all_text: unknown) => ({ document_id: "d1", replies: [{ replace_all_text }] });
  expect(said(answer({ occurrences_changed: 2 }))).toEqual({ done: true, replaced: 2 });
  expect(said(answer({ occurrences_changed: 0 }))).toEqual({ done: true, replaced: 0 });
  // Google's own spelling.
  expect(said({ replies: [{ replaceAllText: { occurrencesChanged: 3 } }] })).toEqual({ done: true, replaced: 3 });
  const unsaid = { done: true, note: expect.stringContaining("didn't say how many places changed") };
  for (const data of [answer({ occurrences_changed: null }), answer({}), answer(null), { document_id: "d1", replies: null }, {}]) expect(said(data)).toEqual(unsaid as never);
  // Adding text replaces nothing: there is no count to miss.
  expect(said({ document_id: "d1", replies: [{}] }, { document: "d1", append: "More" })).toEqual({ done: true });
});

const cells = (data: unknown) => JSON.parse(googleResult("sheets_read", data)) as unknown;
const block = { range: "Sheet1!A1:B2", majorDimension: "ROWS", values: [["a", "b"], ["1", "2"]] };

test("a Sheet read that answers with a list gives each range, an empty one included", () => {
  const ranges = [{ range: "Sheet1!A1:B2", rows: block.values }, { range: "Plan!A1:A2", rows: [] }];
  const valueRanges = [block, { range: "Plan!A1:A2", majorDimension: "ROWS" }];
  expect(cells({ spreadsheet_data: { spreadsheetId: "s1", valueRanges } })).toEqual({ ranges });
  expect(cells({ spreadsheetId: "s1", valueRanges })).toEqual({ ranges });
});

test("a Sheet read that answers with one block alone gives its cells", () => {
  const ranges = [{ range: "Sheet1!A1:B2", rows: block.values }];
  expect(cells({ spreadsheet_data: { spreadsheetId: "s1", valueRanges: block } })).toEqual({ ranges });
  expect(cells({ spreadsheetId: "s1", valueRanges: block })).toEqual({ ranges });
});

test("a Sheet read whose answer holds no cells it can read says that, never that the Sheet is empty", () => {
  for (const data of [{}, { spreadsheet_data: { spreadsheetId: "s1" } }, { valueRanges: null }, { valueRanges: [] }, { valueRanges: {} }, { valueRanges: "a,b" }]) {
    expect(cells(data)).toEqual({ note: expect.stringContaining("couldn't be read") } as never);
  }
});

test("a grant is for one exact call, however its arguments are ordered", () => {
  const key = grantKey("gmail_send", { to: ["a@example.com"], subject: "Hi", body: "x" });
  expect(grantKey("gmail_send", { body: "x", subject: "Hi", to: ["a@example.com"], cc: null })).toBe(key);
  expect(grantKey("gmail_send", { to: ["b@example.com"], subject: "Hi", body: "x" })).not.toBe(key);
  expect(grantKey("gmail_reply", { to: ["a@example.com"], subject: "Hi", body: "x" })).not.toBe(key);
});
