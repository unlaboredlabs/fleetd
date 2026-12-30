import { expect, test } from "bun:test";
import { geminiAnswer } from "../src/managed/driver/gemini.ts";
import { gaveUp } from "../src/node/runner/host/acp.ts";
import { classify, evidence } from "../src/node/runner/host/failure.ts";
import { NOT_FORWARDED } from "../src/shared/managed/driver.ts";

const partial = 'data: {"candidates":[{"content":{"parts":[{"text":"half"}]}}]}\n\n';
const end = 'data: {"candidates":[{"finishReason":"STOP"}]}\n\n';
const answer = (body: string | ReadableStream, signal = new AbortController().signal) =>
  geminiAnswer(Promise.resolve(new Response(body)), true, signal).then(r => r.text());

// agy 1.6.4 reports the final Gemini error in this ACP message, then says end_turn.
function failure({ code, message }: { code: number; message: string }) {
  const chunk = `\n⚠ agent executor error: generating and executing: Error ${code}, Message: ${message}, Status: , Details: []\n`;
  const notice = gaveUp("half" + chunk, chunk)!;
  return classify(evidence({ isError: true, text: notice.text, apiErrorStatus: notice.status, nowMs: 1000 }));
}

test("a dropped Gemini call ends with a network failure before headers or inside an event", async () => {
  const before = await geminiAnswer(Promise.reject(new Error("cut")), true, new AbortController().signal);
  expect(before.status).toBe(400);
  const event = await before.text();
  expect(failure(JSON.parse(event).error)?.class).toBe("network");
  for (const body of [partial, partial + 'data: {"candidates":[', new ReadableStream({
    start(c) { c.enqueue(Buffer.from(partial)); }, pull(c) { c.error(new Error("cut")); },
  })]) expect(await answer(body)).toBe(partial + "data: " + event + "\n\n");
  expect(await answer(partial + end)).toBe(partial + end);
});

test("on a Google sign-in a dropped call ends with its error on a line of its own", async () => {
  const nested = (text: string) => text.replace(/data: (.*)/, 'data: {"response":$1,"traceId":"t"}');
  const google = (body: string) => geminiAnswer(Promise.resolve(new Response(body)), true, new AbortController().signal, true).then(r => r.text());
  expect(await google(nested(partial) + nested(end))).toBe(nested(partial) + nested(end));
  const [half, line] = (await google(nested(partial))).trimEnd().split("\n\n");
  expect(half + "\n\n").toBe(nested(partial));
  const { error } = JSON.parse(line!);
  const chunk = `\n⚠ ${error.status} (code ${error.code}): ${error.message}\n`;
  const notice = gaveUp("half" + chunk, chunk)!;
  expect(classify(evidence({ isError: true, text: notice.text, apiErrorStatus: notice.status, nowMs: 1000 }))?.class).toBe("network");
  expect(await google(nested(partial) + 'data: {"error":{"code":429,"message":"Plan limit reached."}}\n\n')).toBe(nested(partial) + '{"error":{"code":429,"message":"Plan limit reached."}}\n\n');
});

test("a notice that is only fleetd's own failure ends the turn, and is tried again", () => {
  const chunk = `\n⚠ ${NOT_FORWARDED}\n`;
  const notice = gaveUp(chunk, chunk);
  expect(notice?.text).toBe(NOT_FORWARDED);
  expect(classify(evidence({ isError: true, text: notice!.text }))?.class).toBe("overloaded");
});

test("on a Google sign-in agy is never told HTTP 401, which has it renew the stand-in at Google", async () => {
  const refused = (stream: boolean) => geminiAnswer(Promise.resolve(Response.json({ error: { message: "Sign in again." } }, { status: 401 })), stream, new AbortController().signal, true);
  const error = { code: 401, message: "Sign in again.", status: "UNAUTHENTICATED" };
  const told = await refused(true);
  expect([told.status, await told.text()]).toEqual([200, JSON.stringify({ error }) + "\n\n"]);
  const check = await refused(false);
  expect([check.status, await check.json()]).toEqual([400, { error }]);
});

test("Stop doesn't add a Gemini failure", async () => {
  const stop = new AbortController();
  stop.abort();
  expect(await answer(partial, stop.signal)).toBe(partial);
});

for (const [status, message, kind] of [[429, "Too many requests", "rate_limit"], [503, "Busy", "overloaded"]] as const) {
  test(`Gemini HTTP ${status} keeps its reason through the last attempt`, async () => {
    const response = Response.json({ error: { code: status, message } }, { status, headers: { "retry-after": "12" } });
    const got = await geminiAnswer(Promise.resolve(response), true, new AbortController().signal);
    expect(got.status).toBe(status);
    const reason = failure(JSON.parse(await got.text()).error);
    expect(reason).toMatchObject({ class: kind, apiStatus: status });
    expect(reason?.message).toContain(message);
    if (status === 429) expect(reason?.resetAt).toBe(new Date(13000).toISOString());
  });
}
