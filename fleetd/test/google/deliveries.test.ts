// A delivery is taken only signed and fresh, and says which mail came without its text.
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { DELIVERY_AGE_MS, mailLine, verifyDelivery } from "../../src/hub/google/deliveries.ts";

const SECRET = "made-up-secret";
const NOW = Date.parse("2026-12-25T10:00:00Z");
const message = (data: object = {}) => ({
  id: "evt_1",
  type: "composio.trigger.message",
  metadata: { trigger_id: "ti_1", trigger_slug: "GOOGLESUPER_NEW_MESSAGE", connected_account_id: "ca_1", user_id: "u_1" },
  data: { id: "19aa", message_id: "19aa", thread_id: "19a0", sender: "Anna <anna@example.com>", subject: "Contract\n for January", message_text: "The secret plan", message_timestamp: "2026-12-25T09:59:58Z", ...data },
});
const post = (body: unknown, o: { at?: number; secret?: string; id?: string } = {}) => {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const [id, at] = [o.id ?? "msg_1", String(Math.floor((o.at ?? NOW) / 1000))];
  const signature = createHmac("sha256", o.secret ?? SECRET).update(`${id}.${at}.${raw}`).digest("base64");
  return { raw, headers: new Headers({ "webhook-id": id, "webhook-timestamp": at, "webhook-signature": `v1,${signature}` }) };
};

test("a signed delivery names its watch and its mail, never the text", () => {
  const { raw, headers } = post(message());
  expect(verifyDelivery(SECRET, headers, raw, NOW)).toEqual({
    deliveryId: "msg_1", triggerId: "ti_1", kind: "mail", accountId: "ca_1",
    mail: { messageId: "19aa", threadId: "19a0", from: "Anna <anna@example.com>", subject: "Contract for January", atMs: NOW - 2000 },
  });
  // While the secret changes there is a signature by each.
  headers.set("webhook-signature", `v1,${Buffer.alloc(32).toString("base64")} ${headers.get("webhook-signature")}`);
  expect(verifyDelivery(SECRET, headers, raw, NOW)?.kind).toBe("mail");
});

test("one changed, signed by another, old or without its headers is refused", () => {
  const { raw, headers } = post(message());
  expect(verifyDelivery(SECRET, headers, raw.replace("19aa", "19ab"), NOW)).toBeUndefined();
  expect(verifyDelivery("", headers, raw, NOW)).toBeUndefined();
  expect(verifyDelivery("other", headers, raw, NOW)).toBeUndefined();
  expect(verifyDelivery(SECRET, headers, raw, NOW + DELIVERY_AGE_MS + 1000)).toBeUndefined();
  expect(verifyDelivery(SECRET, headers, raw, NOW - DELIVERY_AGE_MS - 1000)).toBeUndefined();
  for (const h of ["webhook-id", "webhook-timestamp", "webhook-signature"]) {
    const less = new Headers(headers);
    less.delete(h);
    expect(verifyDelivery(SECRET, less, raw, NOW)).toBeUndefined();
  }
  const text = post("not json");
  expect(verifyDelivery(SECRET, text.headers, text.raw, NOW)).toBeUndefined();
});

test("a watch the service ended says so, and anything else signed is nothing to act on", () => {
  const ended = post({ id: "e", type: "composio.trigger.disabled", metadata: { trigger_id: "ti_1" }, data: { reason: "auth_failed" } });
  expect(verifyDelivery(SECRET, ended.headers, ended.raw, NOW)).toEqual({ deliveryId: "msg_1", triggerId: "ti_1", kind: "ended", reason: "auth_failed" });
  for (const body of [{ ...message(), type: "composio.connected_account.expired" }, message({ message_id: "../x", id: "" }), {}]) {
    const other = post(body);
    expect(verifyDelivery(SECRET, other.headers, other.raw, NOW)?.kind).toBe("other");
  }
});

test("a line from a mail is one line, with no marks that turn or hide text", () => {
  expect(mailLine("a\u202Eb\u0000\n\u2028 c")).toBe("a b c");
  expect(mailLine("x".repeat(400))).toHaveLength(300);
});
