import { expect, spyOn, test } from "bun:test";
import { composio, ComposioError, composioUser, GOOGLE_SCOPES, missingApps } from "../../src/hub/google/composio.ts";

const KEY = "ak_secret_value";
type Call = { method: string; path: string; body?: Record<string, unknown>; key: string | null };
type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; text?: string };

/** The client over a stand-in service that gives `replies` in turn (the last one again and again). */
function service(...replies: Reply[]) {
  const calls: Call[] = [];
  const http = async (url: string, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? "GET",
      path: url.replace("https://service.example/api", ""),
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}),
      key: new Headers(init?.headers).get("x-api-key"),
    });
    const r = replies.length > 1 ? replies.shift() : replies[0];
    return new Response(r?.text ?? JSON.stringify(r?.body ?? {}), { status: r?.status ?? 200, headers: r?.headers });
  };
  return { api: composio({ key: KEY, http, baseUrl: "https://service.example/api/" }), calls };
}
const failure = async (p: Promise<unknown>): Promise<ComposioError> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  if (!(e instanceof ComposioError)) throw new Error("it didn't fail");
  return e;
};
const RUN = { authConfigId: "ac_1", userId: "u1", accountId: "ca_1", tool: "docs_read", arguments: { document: "d1" } };
const session = { status: 201, body: { session_id: "s1" } };
const done = { body: { result_type: "completed", data: { title: "T", plain_text: "Hello" }, error: null } };

test("the apps left unticked are named; Drive's access covers Docs and Sheets", () => {
  expect(missingApps(GOOGLE_SCOPES.join(" "))).toEqual([]);
  expect(missingApps("https://mail.google.com/ openid")).toEqual(["Calendar", "Drive", "Docs", "Sheets"]);
  expect(missingApps("https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/calendar.events")).toEqual(["Gmail"]);
  expect(missingApps("https://www.googleapis.com/auth/drive.file")).toEqual(["Gmail", "Calendar", "Drive", "Docs", "Sheets"]);
});

test("a person's id at the service says nothing about them and differs by workspace", () => {
  expect(composioUser("w1", "ann@example.com")).toMatch(/^fleetd-[0-9a-f]{40}$/);
  expect(composioUser("w1", "p1")).not.toBe(composioUser("w2", "p1"));
  expect(composioUser("w1", "p1")).not.toBe(composioUser("w1", "p2"));
});

test("the auth config with exactly our access is used again, any other isn't", async () => {
  const managed = { is_composio_managed: true, status: "ENABLED" };
  const found = service({ body: { items: [{ id: "ac_wide", ...managed, credentials: { scopes: [...GOOGLE_SCOPES, "x"] } }, { id: "ac_ours", ...managed, credentials: { scopes: [...GOOGLE_SCOPES].reverse() } }] } });
  expect(await found.api.authConfig()).toBe("ac_ours");
  const none = service({ body: { items: [{ id: "ac_wide", ...managed, credentials: {} }] } }, { status: 201, body: { auth_config: { id: "ac_new" } } });
  expect(await none.api.authConfig()).toBe("ac_new");
  expect(none.calls[1]?.body?.auth_config).toMatchObject({ type: "use_composio_managed_auth", credentials: { scopes: GOOGLE_SCOPES.join(",") } });
});

test("a tool runs in a session pinned to one person's one account and the fixed list, kept for the next call", async () => {
  const s = service(session, done, done);
  const first = await s.api.execute(RUN);
  expect(JSON.parse(first.text)).toEqual({ title: "T", text: "Hello" });
  expect(s.calls[0]?.body).toMatchObject({ user_id: "u1", toolkits: { enable: ["googlesuper"] }, connected_accounts: { googlesuper: ["ca_1"] }, manage_connections: { enable: false }, workbench: { enable: false }, search: { enable: false } });
  const enabled = (s.calls[0]?.body?.tools as { googlesuper: { enable: string[] } }).googlesuper.enable;
  expect(enabled).toContain("GOOGLESUPER_SEND_EMAIL");
  expect(enabled.some((t) => /DELETE_(MESSAGE|THREAD|FILE)/.test(t))).toBe(false);
  await s.api.execute({ ...RUN, session: first.session });
  expect(s.calls.map((c) => c.path)).toEqual(["/tool_router/session", "/tool_router/session/s1/execute", "/tool_router/session/s1/execute"]);
});

test("a kept session made for another list, or gone at the service, is made again", async () => {
  const other = service(session, done);
  await other.api.execute({ ...RUN, session: "000000000000:old" });
  expect(other.calls[1]?.path).toBe("/tool_router/session/s1/execute");
  const { session: kept } = await service(session, done).api.execute(RUN);
  const gone = service({ status: 404, body: { error: { message: "no session", code: 606 } } }, { status: 201, body: { session_id: "s2" } }, done);
  expect((await gone.api.execute({ ...RUN, session: kept })).session).toEndWith(":s2");
});

test("a tool off the list never reaches the service", async () => {
  const s = service(session, done);
  for (const tool of ["gmail_delete", "GOOGLESUPER_DELETE_MESSAGE"]) expect((await failure(s.api.execute({ ...RUN, tool }))).kind).toBe("refused");
  expect(s.calls).toEqual([]);
});

test("each failure says what helps, and none carries the key", async () => {
  const cases: [Reply, ComposioError["kind"]][] = [
    [{ status: 401, body: { error: { message: `Invalid API key: ${KEY}`, code: 801 } } }, "bad_key"],
    [{ status: 403, body: { error: { message: `no ${KEY}`, code: 812 } } }, "bad_key"],
    [{ status: 402, body: { error: { message: `Quota ${KEY}` } } }, "quota"],
    [{ status: 429, headers: { "retry-after": "7" }, body: { error: { code: 7800 } } }, "rate"],
    [{ status: 400, body: { error: { code: 4302, message: "no active connection" } } }, "expired"],
    [{ status: 400, body: { error: { code: 1, message: `bad ${KEY}` } } }, "refused"],
    [{ status: 502, text: `<html>${KEY}` }, "failed"],
    [{ body: { result_type: "failed", error: "Invalid Credentials", data: { status_code: 401 } } }, "expired"],
    [{ body: { result_type: "failed", error: `Not found ${KEY}`, data: { status_code: 404 } } }, "gone"],
    [{ body: { result_type: "failed", error: "The user does not have permission", data: { status_code: 403 } } }, "refused"],
    [{ body: { result_type: "input_required", data: {} } }, "refused"],
  ];
  for (const [reply, kind] of cases) {
    const e = await failure(service(session, reply).api.execute(RUN));
    expect([kind, e.kind]).toEqual([kind, kind]);
    expect(JSON.stringify([e.message, e.stack])).not.toContain(KEY);
  }
  expect((await failure(service(session, cases[3]?.[0] ?? {}).api.execute(RUN))).retryAfterSec).toBe(7);
  // A key short of a permission: only the ones fleetd uses, never the whole project.
  const lacks = (await failure(service(cases[1]?.[0] ?? {}).api.authConfig())).message;
  for (const area of ["Auth configs", "Connected accounts", "Session management", "Session tool execution"]) expect(lacks).toContain(area);
  const down = composio({ key: KEY, http: () => Promise.reject(new Error(`connect ${KEY}`)) });
  expect((await failure(down.execute(RUN))).message).not.toContain(KEY);
});

const CALENDAR = "https://www.googleapis.com/auth/calendar";
/** What a person who ticked only Gmail and Calendar granted. */
const TICKED = `openid https://www.googleapis.com/auth/userinfo.email https://mail.google.com/ ${CALENDAR}.events`;
const granted = (scope: string) => ({ body: { user_id: "u1", status: "ACTIVE", data: { scope } } });
const forbidden = (error: string) => ({ body: { result_type: "failed", error, data: { status_code: 403 } } });

test("an event with a guest is created with the access fleetd asks for", async () => {
  // As the service documents its tool: without `exclude_organizer` it reads the calendar too, which takes one of `more`.
  const more = [CALENDAR, `${CALENDAR}.calendars.readonly`];
  let created: Record<string, unknown> | undefined;
  const http = async (url: string, init?: RequestInit) => {
    if (url.includes("/connected_accounts/")) return Response.json(granted(TICKED).body);
    if (!url.endsWith("/execute")) return Response.json(session.body, { status: 201 });
    const sent = (JSON.parse(String(init?.body)) as { arguments: Record<string, unknown> }).arguments;
    if (sent.exclude_organizer !== true && !TICKED.split(" ").some((s) => more.includes(s))) return Response.json(forbidden("Request had insufficient authentication scopes.").body);
    created = sent;
    return Response.json({ result_type: "completed", data: { response_data: { id: "e1", summary: sent.summary } }, error: null });
  };
  const event = { title: "Plan", start: "2027-03-14T03:00:00", end: "2027-03-14T03:15:00", timezone: "UTC", meet: false, guests: ["ann@example.com"] };
  const { text } = await composio({ key: KEY, http }).execute({ ...RUN, tool: "calendar_create_event", arguments: event });
  expect(JSON.parse(text)).toMatchObject({ event_id: "e1", title: "Plan" });
  expect(created).toMatchObject({ attendees: ["ann@example.com"], send_updates: "all" });
});

test("a bot reads how many places a find and replace changed, and no count for added text", async () => {
  const edit = async (args: Record<string, unknown>, replies: unknown) => {
    const s = service(session, { body: { result_type: "completed", data: { document_id: "d1", replies }, error: null } });
    return JSON.parse((await s.api.execute({ ...RUN, tool: "docs_edit", arguments: { document: "d1", ...args } })).text) as unknown;
  };
  expect(await edit({ find: "old", replace: "new" }, [{ replace_all_text: { occurrences_changed: 0 } }])).toEqual({ done: true, replaced: 0 });
  expect(await edit({ append: "More" }, [{}])).toEqual({ done: true });
});

test("a refusal blames an unticked box only when it was unticked, and else names Google's reason", async () => {
  const warned = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const event = { ...RUN, tool: "calendar_events", arguments: { from: "2026-01-31T00:00:00Z", until: "2026-02-01T00:00:00Z", query: "private words" } };
    const said = async (error: string, ...account: Reply[]) => {
      const e = await failure(service(session, forbidden(error), ...account).api.execute(event));
      return [e.kind, e.message];
    };
    const scopes = "Request had insufficient authentication scopes.";
    expect(await said(scopes, granted("https://mail.google.com/"))).toEqual(["scope", "Calendar wasn't allowed when this Google account signed in."]);
    expect(await said(scopes, granted(TICKED))).toEqual(["refused", "Google refused this action (insufficientPermissions)."]);
    // What was granted can't be learned: no box is blamed.
    expect(await said(scopes, { status: 500 })).toEqual(["refused", "Google refused this action (insufficientPermissions)."]);
    expect(await said('{"error":{"errors":[{"reason":"forbiddenForNonOrganizer"}],"message":"ann@example.com may not"}}')).toEqual(["refused", "Google refused this action (forbiddenForNonOrganizer)."]);
    expect(await said("ann@example.com may not")).toEqual(["refused", "Google refused this action."]);
    // The tool and the code, never the arguments, Google's words or the account.
    const code = (reason: string) => [`google: calendar_events was refused by Google (403 ${reason})`];
    expect(warned.mock.calls).toEqual([...Array.from({ length: 3 }, () => code("insufficientPermissions")), code("forbiddenForNonOrganizer"), code("no reason")]);
    // A card's look-up that is refused says so of itself, never of the mail that waits for its answer.
    const reply = { ...RUN, tool: "gmail_reply", arguments: { thread_id: "t1", to: ["a@example.com"], body: "B" } };
    expect((await failure(service(session, forbidden("no")).api.about(reply))).kind).toBe("refused");
    expect(warned.mock.calls.at(-1)).toEqual(["google: GOOGLESUPER_FETCH_MESSAGE_BY_THREAD_ID was refused by Google (403 no reason)"]);
  } finally {
    warned.mockRestore();
  }
});

test("an account gone at the service is signed out, in words that name no account", async () => {
  const e = await failure(service({ status: 400, body: { error: { code: 4306, message: 'Could not find connected account(s) ca_1 belonging to user "u1"' } } }).api.execute(RUN));
  expect([e.kind, e.message]).toEqual(["expired", "Google's sign-in has ended."]);
});

test("a call that changes something and gets no answer isn't one to try again blindly", async () => {
  const sending = { ...RUN, tool: "gmail_send", arguments: { to: ["a@example.com"], subject: "S", body: "B" } };
  expect((await failure(service(session, { status: 502, text: "" }).api.execute(sending))).message).toContain("may or may not have been done");
  let n = 0;
  const drops = composio({ key: KEY, http: async () => (n++ === 0 ? Response.json(session.body, { status: 201 }) : Promise.reject(new Error("timeout"))) });
  expect((await failure(drops.execute(sending))).message).toContain("may or may not have been done");
  // Nothing ran when no session opened, and a read is safe to repeat.
  expect((await failure(service({ status: 502, text: "" }).api.execute(sending))).message).toContain("Try again");
  expect((await failure(service(session, { status: 502, text: "" }).api.execute(RUN))).message).toContain("Try again");
});

test("a file's link is fetched here without the key, and never reaches the agent", async () => {
  const s = service(session, { body: { result_type: "completed", data: { downloaded_file_content: { s3url: "https://files.example/a?sig=1" } } } }, { text: "﻿Hello" });
  const r = await s.api.execute({ ...RUN, tool: "drive_read", arguments: { file_id: "f1", type: "text/plain" } });
  expect(r.text).toBe("Hello");
  expect(s.calls[2]).toEqual({ method: "GET", path: "https://files.example/a?sig=1", key: null });
  const plain = service(session, { body: { result_type: "completed", data: { downloaded_file_content: { s3url: "http://10.0.0.1/a" } } } });
  expect((await failure(plain.api.execute({ ...RUN, tool: "drive_read", arguments: { file_id: "f1", type: "text/plain" } }))).kind).toBe("failed");
  expect(plain.calls.length).toBe(2);
});

test("whose account it is comes from Google, in a session deleted whatever happens", async () => {
  const s = service(session, { body: { status: 200, data: { sub: "g1", email: "ann@example.com" } } }, {});
  expect(await s.api.who({ userId: "u1", accountId: "ca_1" })).toEqual({ id: "g1", email: "ann@example.com" });
  expect(s.calls[0]?.body?.tools).toBeUndefined();
  expect(s.calls[2]).toMatchObject({ method: "DELETE", path: "/tool_router/session/s1" });
  const no = service(session, { body: { status: 403, data: {} } }, {});
  expect((await failure(no.api.who({ userId: "u1", accountId: "ca_1" }))).kind).toBe("failed");
  expect(no.calls[2]?.method).toBe("DELETE");
});

test("ending access: nothing left to end isn't a failure, a refused key is", async () => {
  expect(await service({ body: {} }).api.revoke("ca_1")).toBe(true);
  for (const status of [400, 404, 409]) expect(await service({ status }).api.revoke("ca_1")).toBe(false);
  for (const status of [401, 403, 429, 500]) await failure(service({ status }).api.revoke("ca_1"));
  await service({ status: 404 }).api.remove("ca_1");
  await failure(service({ status: 500 }).api.remove("ca_1"));
});

test("a sign-in opens only an https address, and an account is read as the service has it", async () => {
  const link = service({ status: 201, body: { redirect_url: "https://sign.example/1", connected_account_id: "ca_1" } });
  expect(await link.api.link({ authConfigId: "ac_1", userId: "u1", callbackUrl: "https://hub.example/cb" })).toEqual({ url: "https://sign.example/1", accountId: "ca_1" });
  await failure(service({ body: { redirect_url: "javascript:alert(1)", connected_account_id: "ca_1" } }).api.link({ authConfigId: "a", userId: "u", callbackUrl: "https://x" }));
  expect(await service({ body: { user_id: "u1", status: "ACTIVE", data: { scope: "https://mail.google.com/" } } }).api.account("ca_1")).toEqual({ userId: "u1", active: true, missing: ["Calendar", "Drive", "Docs", "Sheets"] });
  expect((await service({ body: { user_id: "u1", status: "FAILED" } }).api.account("ca_1")).active).toBe(false);
});

test("what a card names is looked up: the mail a reply answers, a changed event and a shared file, and nothing for any other call", async () => {
  const mail = (labelIds: string[], at: string, sender: string, subject = "Lunch") => ({ labelIds, messageTimestamp: at, sender, subject });
  const got = (data: unknown) => ({ body: { result_type: "completed", data, error: null } });
  const about = async (tool: string, args: Record<string, unknown>, data: unknown) => {
    const s = service(session, got(data));
    const out = await s.api.about({ ...RUN, tool, arguments: args });
    return { about: out.about, sent: s.calls[1]?.body };
  };
  const reply = { thread_id: "19aa", to: ["ana@example.com"], body: "Yes" };
  const thread = [
    mail(["SENT"], "2026-12-03T10:00:00Z", "me@example.com"),
    mail(["INBOX"], "2026-12-02T10:00:00Z", "Ana <ana@example.com>", "Re: Lunch"),
    mail(["INBOX"], "2026-12-01T10:00:00Z", "Bo <bo@example.com>"),
    mail(["DRAFT"], "2026-12-04T10:00:00Z", "me@example.com", "Not this"),
  ];
  // The latest delivered mail, even our own, whatever order they come in.
  for (const messages of [thread, [...thread].reverse()]) {
    expect(await about("gmail_reply", reply, { messages })).toEqual({
      about: { title: "Lunch", from: "me@example.com" },
      sent: { tool_slug: "GOOGLESUPER_FETCH_MESSAGE_BY_THREAD_ID", arguments: { thread_id: "19aa" } },
    });
  }
  expect((await about("gmail_reply", reply, { messages: thread.slice(1) })).about).toEqual({ title: "Re: Lunch", from: "Ana <ana@example.com>" });
  expect((await about("gmail_reply", reply, { messages: thread.slice(-1) })).about).toBeUndefined();
  // With more pages the newest may not be here: its subject alone, never a wrong name.
  expect((await about("gmail_reply", reply, { messages: thread.slice(1), nextPageToken: "2" })).about).toEqual({ title: "Re: Lunch" });
  expect((await about("gmail_reply", reply, { messages: [] })).about).toBeUndefined();
  expect((await about("gmail_reply", reply, { messages: [mail(["INBOX"], "2026-12-01T10:00:00Z", "a", "s".repeat(900))] })).about?.title).toHaveLength(499);

  // A saved draft, out of Gmail's own parts: everyone it goes to, and its text.
  const b64 = (text: string) => Buffer.from(text).toString("base64url");
  const headers = [{ name: "To", value: '"Kowalska, Anna" <anna@example.com>, bo@example.com' }, { name: "Cc", value: "cy@example.com" }, { name: "Subject", value: "Re: Contract" }];
  const draft = (payload: object) => ({ id: "d1", message: { id: "m1", payload: { headers, ...payload } } });
  const plain = { mimeType: "text/plain", body: { data: b64("Yes, that's fine.\n\nSam – ok") } };
  const html = { mimeType: "text/html", body: { data: b64("<div>Q&amp;A &lt;b&gt;<br>Sam</div>") } };
  const shown = { title: "Re: Contract", to: ['"Kowalska, Anna" <anna@example.com>', "bo@example.com", "cy@example.com"], text: "Yes, that's fine.\n\nSam – ok" };
  for (const data of [draft({ mimeType: "multipart/alternative", parts: [html, plain] }), { response_data: draft(plain) }]) {
    expect(await about("gmail_send_draft", { draft_id: "d1" }, data)).toEqual({ about: shown, sent: { tool_slug: "GOOGLESUPER_GET_DRAFT", arguments: { draft_id: "d1", format: "full" } } });
  }
  expect((await about("gmail_send_draft", { draft_id: "d1" }, draft(html))).about).toEqual({ ...shown, text: "Q&A <b>\nSam" });
  // Nobody it goes to, no text to read, or a file with it: the card says it couldn't read all of it.
  const file = { mimeType: "application/pdf", filename: "offer.pdf", body: { attachmentId: "a1" } };
  // An empty plain part beside the real text, and a mail with nothing in it.
  const empty = { mimeType: "text/plain", body: { size: 0 } };
  expect((await about("gmail_send_draft", { draft_id: "d1" }, draft({ mimeType: "multipart/alternative", parts: [empty, html] }))).about).toEqual({ ...shown, text: "Q&A <b>\nSam" });
  expect((await about("gmail_send_draft", { draft_id: "d1" }, draft(empty))).about).toEqual({ ...shown, text: "" });
  // Text that is kept elsewhere, comes in two parts or is only a picture isn't an empty mail.
  const kept = { mimeType: "text/plain", body: { size: 500, attachmentId: "att1" } };
  const picture = { mimeType: "text/html", body: { data: Buffer.from('<img src="https://example.com/a.png">').toString("base64url") } };
  for (const payload of [kept, { mimeType: "text/plain" }, { parts: [kept, html] }, { parts: [empty, { ...kept, mimeType: "text/html" }] }, { parts: [plain, plain] }, picture]) expect((await about("gmail_send_draft", { draft_id: "d1" }, draft(payload))).about).toBeUndefined();
  for (const data of [{}, draft({}), draft({ parts: [plain, file] }), { message: { to: "anna@example.com", subject: "Re: Contract", messageText: "Yes" } }, { message: { payload: { ...plain, headers: [] } } }]) expect((await about("gmail_send_draft", { draft_id: "d1" }, data)).about).toBeUndefined();

  const share = { file_id: "https://drive.google.com/file/d/1Bxi/view", with: "ana@example.com", role: "reader" };
  expect(await about("drive_share", share, { id: "1Bxi", name: "Q3 plan", mimeType: "text/plain" })).toEqual({
    about: { title: "Q3 plan" },
    sent: { tool_slug: "GOOGLESUPER_GET_FILE_METADATA", arguments: { fileId: "1Bxi", fields: "id,name,mimeType", supportsAllDrives: true } },
  });
  expect((await about("drive_share", share, { name: "Plans", mimeType: "application/vnd.google-apps.folder" })).about).toEqual({ title: "Plans", folder: true });
  expect((await about("drive_share", share, {})).about).toBeUndefined();

  const change = { event_id: "e1", title: "Late lunch" };
  const sent = { tool_slug: "GOOGLESUPER_EVENTS_GET", arguments: { calendar_id: "primary", event_id: "e1" } };
  for (const data of [{ id: "e1", summary: "Lunch" }, { response_data: { id: "e1", summary: "Lunch" } }]) expect(await about("calendar_update_event", change, data)).toEqual({ about: { title: "Lunch", guests: [] }, sent });
  expect((await about("calendar_update_event", { ...change, calendar: "team@example.com" }, {})).sent).toMatchObject({ arguments: { calendar_id: "team@example.com" } });
  // An event with no title has none; an answer without an event says nothing.
  expect((await about("calendar_update_event", change, { id: "e1" })).about).toEqual({ title: "", guests: [] });
  expect((await about("calendar_update_event", change, {})).about).toBeUndefined();

  // Its guests, whom Google tells of the change: all of them, or marked when some are missing.
  const invited = async (event: object) => (await about("calendar_update_event", change, { id: "e1", summary: "Lunch", ...event })).about;
  const attendees = [{ email: "ana@example.com", responseStatus: "accepted" }, { email: "bo@example.com" }];
  const guests = ["ana@example.com", "bo@example.com"];
  expect(await invited({ attendees })).toEqual({ title: "Lunch", guests });
  expect(await invited({ attendees, guestsCanSeeOtherGuests: false, organizer: { self: true } })).toEqual({ title: "Lunch", guests });
  for (const some of [{ attendees, attendeesOmitted: true }, { attendees: [...attendees, { displayName: "Cy" }] }, { attendees, guestsCanSeeOtherGuests: false }]) {
    expect(await invited(some)).toEqual({ title: "Lunch", guests, moreGuests: true });
  }
  expect(await invited({ attendeesOmitted: true })).toEqual({ title: "Lunch", moreGuests: true });
  const crowd = await invited({ attendees: Array.from({ length: 201 }, (_, i) => ({ email: `g${String(i)}@example.com` })) });
  expect([crowd?.guests?.length, crowd?.moreGuests]).toEqual([200, true]);

  // Its time and place now, on the clock the change is given on.
  const now = async (event: object, more: object = {}) => (await about("calendar_update_event", { ...change, ...more }, { id: "e1", summary: "Lunch", ...event })).about;
  const at = (start: string, end: string) => ({ start: { dateTime: start, timeZone: "Europe/London" }, end: { dateTime: end, timeZone: "Europe/London" } });
  const summer = at("2026-07-03T12:30:00+01:00", "2026-07-03T13:30:00+01:00");
  expect(await now({ ...summer, location: "Dishoom" })).toEqual({ title: "Lunch", guests: [], start: "2026-07-03T12:30:00", end: "2026-07-03T13:30:00", timezone: "Europe/London", location: "Dishoom" });
  expect(await now(summer, { timezone: "Asia/Tokyo" })).toMatchObject({ start: "2026-07-03T20:30:00", end: "2026-07-03T21:30:00", timezone: "Asia/Tokyo" });
  expect(await now({ start: { date: "2026-07-03" }, end: { date: "2026-07-05" } })).toEqual({ title: "Lunch", guests: [], start: "2026-07-03", end: "2026-07-05" });
  // Half a time, or one on no clock there is, isn't said.
  for (const odd of [{ start: summer.start }, at("tomorrow", "2026-07-03T13:30:00+01:00")]) expect(await now(odd)).toEqual({ title: "Lunch", guests: [] });
  expect(await now(summer, { timezone: "Mars/Base" })).toEqual({ title: "Lunch", guests: [] });

  // A call that names all itself, or that wouldn't run: nothing is asked.
  for (const [tool, args] of [["gmail_send", { to: ["a@example.com"], subject: "S", body: "B" }], ["gmail_reply", { to: ["a@example.com"] }]] as const) {
    const s = service(session, done);
    expect(await s.api.about({ ...RUN, tool, arguments: args })).toEqual({});
    expect(s.calls).toEqual([]);
  }
});

test("a watch is made for one account and one search, and ending one that's gone is no failure", async () => {
  const s = service({ status: 201, body: { trigger_id: "ti_1", type: "webhook" } });
  expect(await s.api.watchMail({ userId: "u1", accountId: "ca_1", query: "in:inbox", url: "https://hub.example/hooks/google" })).toEqual({ triggerId: "ti_1", pushed: true });
  expect(s.calls[0]).toMatchObject({ method: "POST", path: "/trigger_instances/GOOGLESUPER_NEW_MESSAGE/upsert", body: { user_id: "u1", connected_account_id: "ca_1", trigger_config: { query: "in:inbox" }, polling_interval: 1, egress_url: "https://hub.example/hooks/google" } });
  expect((await service({ body: { trigger_id: "ti_1", type: "poll" } }).api.watchMail({ userId: "u1", accountId: "ca_1", query: "q" })).pushed).toBe(false);
  for (const status of [200, 404, 409, 410]) {
    const e = service({ status });
    await e.api.unwatchMail("ti_1");
    expect(e.calls[0]).toMatchObject({ method: "DELETE", path: "/trigger_instances/manage/ti_1" });
  }
  expect((await failure(service({ status: 500 }).api.unwatchMail("ti_1"))).kind).toBe("failed");
  // A key that can't watch still reads mail: it isn't a bad key.
  const no = { status: 403, body: { error: { code: 812 } } };
  expect((await failure(service(no).api.watchMail({ userId: "u1", accountId: "ca_1", query: "q" }))).kind).toBe("refused");
  expect((await failure(service(no).api.unwatchMail("ti_1"))).kind).toBe("refused");
});

test("the project's one deliveries setting is made once, and someone else's is left as it is", async () => {
  const url = "https://hub.example/hooks/google";
  const events = ["composio.trigger.message", "composio.trigger.disabled"];
  const row = (more: object = {}) => ({ id: "ws_1", webhook_url: url, secret: "s", version: "V3", enabled_events: events, ...more });
  const none = service({ body: { items: [] } }, { status: 201, body: row() });
  expect(await none.api.deliveries(url)).toEqual({ id: "ws_1", url, secret: "s" });
  expect(none.calls[1]).toMatchObject({ method: "POST", body: { webhook_url: url, enabled_events: events, version: "V3" } });
  const has = service({ body: { items: [row()] } });
  await has.api.deliveries(url);
  expect(has.calls).toHaveLength(1);
  const less = service({ body: { items: [row({ enabled_events: ["composio.connected_account.expired"] })] } }, { body: row() });
  await less.api.deliveries(url);
  expect(less.calls[1]).toMatchObject({ method: "PATCH", path: "/webhook_subscriptions/ws_1", body: { enabled_events: ["composio.connected_account.expired", ...events] } });
  const other = service({ body: { items: [row({ webhook_url: "https://other.example/x" })] } });
  expect((await other.api.deliveries(url)).url).toBe("https://other.example/x");
  expect(other.calls).toHaveLength(1);
  expect((await failure(service({ body: { items: [row({ webhook_url: "https://other.example/x", enabled_events: [] })] } }).api.deliveries(url))).kind).toBe("refused");
});

test("a look is one call: the mails newest first with the start of their text, no drafts, and where older ones are", async () => {
  const mail = (id: string, at: string, more: object = {}) => ({ messageId: id, threadId: "t", sender: "Ana <ana@example.com>", subject: "Lunch", messageTimestamp: at, messageText: "x".repeat(9000), labelIds: ["INBOX"], ...more });
  const s = service(session, { body: { result_type: "completed", error: null, data: { messages: [mail("a", "2026-12-25T09:00:00Z"), mail("b", "2026-12-25T10:00:00Z"), mail("c", "2026-12-25T10:00:00Z", { labelIds: ["DRAFT"] })], nextPageToken: "2" } } });
  const look = await s.api.mailSince({ authConfigId: "ac_1", userId: "u1", accountId: "ca_1" }, "in:inbox", 1_766_650_000_123);
  expect([look.mails.map((m) => m.messageId), look.page, look.mails[0]?.text?.length, look.session]).toEqual([["b", "a"], "2", 4000, "s1"].map((x, i) => (i === 3 ? expect.stringMatching(/:s1$/) : x)));
  expect(s.calls[1]?.body).toMatchObject({ tool_slug: "GOOGLESUPER_FETCH_EMAILS", arguments: { query: "in:inbox after:1766650000", max_results: 50, include_payload: false } });
  expect(s.calls).toHaveLength(2);
});
