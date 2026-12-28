// What this process sends the database and gets back, by what it is for: a job's kind, a tool, or the line that opened
// the transaction, then the statement's verb and first table (`job train.step · update changes`). It shows which
// statements carry the traffic, which a host's counts by address can't. Names only: never a value, nor a statement's text.
//
// One transaction in SAMPLE is measured, every statement of it, and counted SAMPLE times: its values as Bun binds them
// and its rows as Postgres answers them. TLS, packets, and a prepared statement's text and its columns' names, which pass
// once per connection, aren't in it; those of one made by `unsafe` without values pass every time, and are. A row doesn't say its columns' types: a small whole number counts as an int4 even from
// a float8, and an array as jsonb's.
import { AsyncLocalStorage } from "node:async_hooks";

export const SAMPLE = 16;
/** Bind with the prepared statement's name, Execute, Flush and Sync, less the values. */
const STATEMENT_BYTES = 76;
/** A statement that isn't prepared, as Query and Sync, less its text; and each column its answer names, less the name. */
const TEXT_BYTES = 11;
const COLUMN_BYTES = 19;
/** A value's length and its format, before the value. */
const VALUE_BYTES = 6;
/** An answer to a statement, less its rows. */
const ANSWER_BYTES = 25;
/** What a row takes before its values, and each value's length. */
const ROW_BYTES = 7;
const FIELD_BYTES = 4;
/** The most names kept: one past them is counted as `other`. */
const NAMES = 2_000;

export type Carried = { n: number; sent: number; received: number };

const counts = new Map<string, Carried>();
const since = Date.now();
/** What the transaction under way is counted as, when it is one of those measured. */
const measured = new AsyncLocalStorage<string | undefined>();
/** Each statement's values: one put into another statement is part of that one, as only that one is sent. */
const parts = new WeakMap<object, readonly unknown[]>();

/** Runs `work`, a transaction opened for `whom`, and measures its statements when it is one of the sample: one inside another is a draw of its own. */
export const measuring = <T>(whom: () => string, work: () => T): T => {
  const drawn = Math.random() * SAMPLE < 1;
  return drawn || measured.getStore() !== undefined ? measured.run(drawn ? whom() : undefined, work) : work();
};

const WORDS = /\b(insert\s+into|update|delete\s+from|from)\s+(?:only\s+)?([a-z_][a-z0-9_]*)/i;
/** A statement's verb and the first table it names; its first word when it names none. */
export function named(text: string): string {
  const found = WORDS.exec(text);
  if (found) return `${(found[1] as string).toLowerCase().replace(/\s+/g, " ")} ${(found[2] as string).toLowerCase()}`;
  return /^\s*([a-z]+)/i.exec(text)?.[1]?.toLowerCase() ?? "other";
}

const whole = (n: number) => Number.isInteger(n) && Math.abs(n) < 2 ** 31;

/** A scalar's bytes on the wire, the same both ways but for a large whole number; undefined for an object or an array. */
function scalar(value: unknown): number | undefined {
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") return Buffer.byteLength(value);
  if (typeof value === "number") return whole(value) ? 4 : 8;
  if (typeof value === "boolean") return 1;
  if (typeof value === "bigint") return String(value).length;
  if (value instanceof Date) return 8;
  // A bytea; an int4[] or float4[] comes as a typed array of its elements, each with its length on the wire.
  if (ArrayBuffer.isView(value)) return value instanceof Uint8Array ? value.byteLength : 20 + 2 * value.byteLength;
  return undefined;
}

/** What a value of a statement adds to it: a fragment its own values, `tx(rows)` each of its rows' columns, `tx.array` its text. */
function sending(value: unknown): number {
  const plain = scalar(value);
  if (plain !== undefined) return VALUE_BYTES + (typeof value === "number" && Number.isInteger(value) && !whole(value) ? String(value).length : plain);
  const part = parts.get(value as object);
  if (part) return part.reduce<number>((sum, one) => sum + sending(one), 0);
  const { value: rows, columns, serializedValues } = value as { value?: unknown; columns?: unknown; serializedValues?: unknown };
  if (typeof serializedValues === "string") return VALUE_BYTES + Buffer.byteLength(serializedValues);
  if (value?.constructor?.name === "SQLHelper" && Array.isArray(rows) && Array.isArray(columns)) {
    return rows.reduce<number>((sum, row) => sum + (columns.length && row !== null && typeof row === "object" ? columns.reduce<number>((own, column) => own + sending(row[column]), 0) : sending(row)), 0);
  }
  return VALUE_BYTES + json(value);
}

function json(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "");
  } catch {
    return 0;
  }
}

/** The spaces jsonb's text has and JSON.stringify's hasn't: one after each colon, and one after each comma. */
function spaces(value: unknown): number {
  if (value === null || typeof value !== "object") return 0;
  const within = Object.values(value);
  return Math.max(0, within.length - 1) + (Array.isArray(value) ? 0 : within.length) + within.reduce<number>((sum, one) => sum + spaces(one), 0);
}

/** The columns an answer to `text` names, when it isn't prepared: its first row's, else those the statement itself lists. */
function columns(text: string, row: unknown): number {
  const names = row !== null && typeof row === "object" ? Object.keys(row) : (/^\s*select\s+(.+?)\s+from\b/is.exec(text)?.[1]?.split(/,\s*/) ?? []);
  return names.length && ROW_BYTES + names.reduce((sum, name) => sum + COLUMN_BYTES + Buffer.byteLength(name), 0);
}

const answering = (value: unknown) => FIELD_BYTES + (scalar(value) ?? json(value) + spaces(value));

/** The same of a statement that isn't prepared, whose answer comes as text: a bytea in hex, a time to the microsecond. */
function answeringText(value: unknown): number {
  if (typeof value === "number") return FIELD_BYTES + String(value).length;
  if (value instanceof Date) return FIELD_BYTES + "2026-01-01 00:00:00.000001+00".length;
  if (value instanceof Uint8Array) return FIELD_BYTES + 2 + 2 * value.byteLength;
  if (ArrayBuffer.isView(value)) return FIELD_BYTES + 1 + [...(value as Int32Array)].reduce((sum, one) => sum + 1 + String(one).length, 0);
  return answering(value);
}

/** A statement just made from `args` (its text and its values), counted once Postgres answers it: one put into another never is. */
export function carried(made: Promise<unknown>, args: readonly unknown[]): void {
  const [strings, ...rest] = args;
  if (!(typeof strings === "string" || (Array.isArray(strings) && "raw" in strings))) return;
  const values: readonly unknown[] = typeof strings === "string" ? (Array.isArray(rest[0]) ? rest[0] : []) : rest;
  parts.set(made, values);
  const whom = measured.getStore();
  if (whom === undefined) return;
  const text = typeof strings === "string" && values.length === 0 ? strings : undefined;
  const sent = (text === undefined ? STATEMENT_BYTES : TEXT_BYTES + Buffer.byteLength(text)) + values.reduce<number>((sum, value) => sum + sending(value), 0);
  const answered = (received: number) => {
    const name = `${whom} · ${named(typeof strings === "string" ? strings : strings.join(" "))}`;
    const key = counts.has(name) || counts.size < NAMES ? name : "other";
    const count = counts.get(key) ?? { n: 0, sent: 0, received: 0 };
    count.n += SAMPLE;
    count.sent += SAMPLE * sent;
    count.received += SAMPLE * received;
    counts.set(key, count);
  };
  Promise.prototype.then.call(
    made,
    (rows: unknown) => answered(ANSWER_BYTES + (text === undefined ? 0 : columns(text, Array.isArray(rows) ? rows[0] : undefined)) + (Array.isArray(rows) ? rows.reduce<number>((sum, row) => sum + ROW_BYTES + Object.values(row ?? {}).reduce<number>((own, value) => own + (text === undefined ? answering : answeringText)(value), 0), 0) : 0)),
    // Refused by Postgres (its error names an SQLSTATE), so it was sent; one that failed here never was.
    (error: { errno?: unknown; message?: string } | undefined) => {
      if (typeof error?.errno === "string" && /^[0-9A-Z]{5}$/.test(error.errno)) answered(ANSWER_BYTES + (error.message?.length ?? 0));
    },
  );
}

export type DbTraffic = { since: number; sent: number; received: number; top: (Carried & { name: string })[] };

/** Since the process started: all that was counted, and the `most` names that sent and that received the most. */
export function dbTraffic(most = 25): DbTraffic {
  const all = [...counts].map(([name, count]) => ({ name, ...count }));
  const top = new Set([...all.sort((a, b) => b.received - a.received).slice(0, most), ...all.sort((a, b) => b.sent - a.sent).slice(0, most)]);
  const sum = (way: "sent" | "received") => all.reduce((total, count) => total + count[way], 0);
  return { since, sent: sum("sent"), received: sum("received"), top: all.filter((count) => top.has(count)) };
}
