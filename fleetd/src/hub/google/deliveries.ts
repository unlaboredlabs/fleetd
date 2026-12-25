// What Composio posts when a watched account has new mail: its signature checked, then the one mail or the end of a
// watch read out of it. Pure: the hub and fleetd's cloud both take deliveries through here. The body is content from
// outside; whoever keeps something of it keeps ids, sender and subject, never the text.
import { createHmac, timingSafeEqual } from "node:crypto";

/** The trigger a watch is, and the two events a watch's address takes. */
export const MAIL_TRIGGER = "GOOGLESUPER_NEW_MESSAGE";
export const MAIL_EVENT = "composio.trigger.message";
export const ENDED_EVENT = "composio.trigger.disabled";
/** A delivery this old, or as far ahead, is refused: someone may be sending it again. */
export const DELIVERY_AGE_MS = 5 * 60_000;
/** The largest delivery taken; it carries the whole mail. A larger one is found by the look for missed mail. */
export const DELIVERY_MAX = 10 * 1024 * 1024;

/** A mail as the service tells of it. Its text is for the reader alone and never kept. */
export type Mail = { messageId: string; threadId: string; from: string; subject: string; atMs: number; text?: string };
/** `deliveryId` is the same on every try of one delivery. */
export type Delivery = { deliveryId: string; triggerId: string } & (
  /** Without the mail's text: a delivery says that mail came, and the look a minute later reads it. */
  | { kind: "mail"; accountId?: string; mail: Mail }
  /** The service ended the watch by itself. */
  | { kind: "ended"; reason?: string }
  /** Signed, and nothing a watch acts on. */
  | { kind: "other" }
);

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** Text from a mail as one line: no breaks, no control or direction marks, at most `max` characters. */
export function mailLine(v: unknown, max = 300): string {
  const flat = String(v ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** One mail of the service's, in a delivery's words or a tool answer's; undefined for one with no id. */
export function mailOf(v: unknown): Mail | undefined {
  const m = obj(v);
  const id = str(m.message_id) ?? str(m.messageId) ?? str(m.id);
  if (id === undefined || !ID.test(id)) return undefined;
  const thread = str(m.thread_id) ?? str(m.threadId) ?? id;
  const at = Date.parse(String(m.message_timestamp ?? m.messageTimestamp ?? ""));
  const text = str(m.message_text) ?? str(m.messageText);
  return {
    messageId: id,
    threadId: ID.test(thread) ? thread : id,
    from: mailLine(m.sender) || "Unknown sender",
    subject: mailLine(m.subject),
    atMs: Number.isFinite(at) ? at : 0,
    ...(text === undefined ? {} : { text }),
  };
}

/** Whether one of the signatures a header carries (`v1,<base64>`, more than one while a secret changes) is ours. */
function signed(secret: string, signature: string, over: string): boolean {
  const ours = createHmac("sha256", secret).update(over).digest();
  return signature.split(/\s+/).some((part) => {
    const given = Buffer.from(part.includes(",") ? part.slice(part.indexOf(",") + 1) : part, "base64");
    return given.length === ours.length && timingSafeEqual(given, ours);
  });
}

/** A delivery, once its signature and time are right; undefined for anything else, which is answered 401. */
export function verifyDelivery(secret: string, headers: Headers, rawBody: string, nowMs: number): Delivery | undefined {
  const deliveryId = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const signature = headers.get("webhook-signature");
  if (secret === "" || !deliveryId || !timestamp || !signature || deliveryId.length > 200) return undefined;
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(nowMs - Number(timestamp) * 1000) > DELIVERY_AGE_MS) return undefined;
  if (!signed(secret, signature, `${deliveryId}.${timestamp}.${rawBody}`)) return undefined;
  let body: Json;
  try {
    body = obj(JSON.parse(rawBody));
  } catch {
    return undefined;
  }
  const meta = obj(body.metadata);
  const data = obj(body.data);
  const triggerId = str(meta.trigger_id) ?? str(data.trigger_id) ?? str(data.id) ?? "";
  const accountId = str(meta.connected_account_id);
  if (body.type === ENDED_EVENT && triggerId !== "") {
    const reason = mailLine(data.reason ?? data.disabled_reason ?? data.message, 200);
    return { deliveryId, triggerId, kind: "ended", ...(reason === "" ? {} : { reason }) };
  }
  const mail = body.type === MAIL_EVENT && meta.trigger_slug === MAIL_TRIGGER ? mailOf(data) : undefined;
  if (mail === undefined || triggerId === "") return { deliveryId, triggerId, kind: "other" };
  delete mail.text;
  return { deliveryId, triggerId, kind: "mail", ...(accountId === undefined ? {} : { accountId }), mail };
}
