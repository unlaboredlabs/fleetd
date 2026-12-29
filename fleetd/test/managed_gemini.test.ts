import { expect, test } from "bun:test";
import { geminiAnswer } from "../src/managed/driver/gemini.ts";
import { gaveUp } from "../src/node/runner/host/acp.ts";
import { classify, evidence } from "../src/node/runner/host/failure.ts";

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
