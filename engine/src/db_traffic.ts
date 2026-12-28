// What this process sends the database and gets back, by what it is for: a job's kind, a tool, or the line that opened
// the transaction, then the statement's verb and first table (`job train.step · update changes`). It shows which
// statements carry the traffic, which a host's counts by address can't. Names only: never a value, nor a statement's text.
//
// One transaction in SAMPLE is measured, every statement of it, and counted SAMPLE times: the sizes of its values and
// of its rows' as text, which is near what the wire carries. TLS, packets and a statement's text, sent once per
// connection, aren't in it.
import { AsyncLocalStorage } from "node:async_hooks";

export const SAMPLE = 16;
/** Bind, Describe, Execute and Sync, with the prepared statement's name, less its values. */
const STATEMENT_BYTES = 60;
/** What a row takes before its values. */
const ROW_BYTES = 7;
/** The most names kept: one past them is counted as `other`. */
const NAMES = 2_000;

export type Carried = { n: number; sent: number; received: number };

const counts = new Map<string, Carried>();
const since = Date.now();
/** What the transaction under way is counted as, when it is one of those measured. */
const measured = new AsyncLocalStorage<string | undefined>();
/** Each statement's own size: one put into another statement is that one's, as only that one is sent. */
const sizes = new WeakMap<object, number>();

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

function size(value: unknown): number {
  if (value === null || value === undefined) return 4;
  if (typeof value === "string") return Buffer.byteLength(value) + 4;
  if (value instanceof Date) return 12;
  if (ArrayBuffer.isView(value)) return value.byteLength + 4;
  if (typeof value !== "object") return String(value).length + 4;
  const part = sizes.get(value);
  if (part !== undefined) return part;
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "") + 4;
  } catch {
    return 4;
  }
}

/** A statement just made from `args` (its text and its values), counted once it is answered: one put into another never is. */
export function carried(made: Promise<unknown>, args: readonly unknown[]): void {
  const whom = measured.getStore();
  const [strings, ...values] = args;
  if (whom === undefined || !(typeof strings === "string" || (Array.isArray(strings) && "raw" in strings))) return;
  const sent = values.reduce<number>((sum, value) => sum + size(value), 0);
  sizes.set(made, sent);
  Promise.prototype.then.call(
    made,
    (rows: unknown) => {
      const name = `${whom} · ${named(typeof strings === "string" ? strings : strings.join(" "))}`;
      const key = counts.has(name) || counts.size < NAMES ? name : "other";
      const count = counts.get(key) ?? { n: 0, sent: 0, received: 0 };
      count.n += SAMPLE;
      count.sent += SAMPLE * (sent + STATEMENT_BYTES);
      if (Array.isArray(rows)) for (const row of rows) count.received += SAMPLE * (ROW_BYTES + Object.values(row ?? {}).reduce<number>((sum, value) => sum + size(value), 0));
      counts.set(key, count);
    },
    () => {},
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
