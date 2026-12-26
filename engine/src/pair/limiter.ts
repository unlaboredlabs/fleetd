// Wrong codes tried at POST /pair and /pair/mac, per remote address (the hub's pair/http.ts `Limiter`). The hub
// keeps each address's failure times in memory; here each failure is a row of the team's, so every instance counts
// the same attempts. Over MAX_FAILURES in a minute from one address and its next short code is refused unread: a
// short code is guessable, so an address that has been guessing loses its tries for the minute, a right one included.
// A long credential (an invite's 80-bit code, a webhook's secret) is checked first and a right one is always served.
//
// Across addresses, a team's wrong pairing codes count per hour in one row (`pair_wrong_codes`): past
// TEAM_MAX_FAILURES, wrong codes are answered 429 and the team's owners get an event, while every code is still
// checked and a right one pairs. So the count is an alarm, not a brake on guessing: what bounds a short code's
// guesses is the per-address block and its 15 minutes, and an invite's is its 80 bits. Nothing here closes a code: a
// stranger who knows the team's name can't shut its pairing.
import { isIP } from "node:net";
import { isoMs } from "fleetd/hub/store/time";
import { append, type Tx } from "../area.ts";

export const MAX_FAILURES = 5;
export const FAILURE_WINDOW_MS = 60_000;
/** Wrong pairing codes a team takes from every address together in TEAM_WINDOW_MS. */
export const TEAM_MAX_FAILURES = 100;
export const TEAM_WINDOW_MS = 60 * 60_000;

/** An IPv6 address's eight groups, each as lowercase hex without leading zeros (the hub's pair/urls.ts). */
function expand6(address: string): string[] {
  const [head = "", tail] = address.split("::");
  const parts = (s: string) => (s === "" ? [] : s.split(":"));
  const h = parts(head);
  const t = tail === undefined ? [] : parts(tail);
  return [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t].map((g) => Number.parseInt(g, 16).toString(16));
}

/**
 * Whose attempts count together: an IPv6 address's /48 (`prefix` 48, 64 or any whole group), since anyone can rent
 * a /48 and its 65,536 /64s would each be a fresh count, and an IPv4 address as itself, however it reached the
 * listener (`::ffff:a.b.c.d` on a dual-stack one).
 */
export function bucket(address: string | undefined, prefix: 16 | 32 | 48 | 64 = 48): string {
  if (address === undefined) return "";
  const plain = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(plain);
  if (mapped) return mapped[1] as string;
  if (isIP(plain) !== 6) return plain;
  return `${expand6(plain).slice(0, prefix / 16).join(":")}::/${prefix}`;
}

/** Whether `address` has had MAX_FAILURES wrong codes in the last minute. */
export async function blocked(tx: Tx, address: string | undefined, now: number): Promise<boolean> {
  const [row] = await tx<{ n: string }[]>`select count(*) as n from pair_failures
    where bucket = ${bucket(address)} and at_ms > ${now - FAILURE_WINDOW_MS}`;
  return Number(row?.n ?? 0) >= MAX_FAILURES;
}

/**
 * A wrong code from `address`; the team's failures older than the window go at the same time. An address already
 * blocked adds no row: it holds at most MAX_FAILURES a minute, however fast it sends.
 */
export async function failed(tx: Tx, address: string | undefined, now: number): Promise<void> {
  await tx`delete from pair_failures where at_ms <= ${now - FAILURE_WINDOW_MS}`;
  if (await blocked(tx, address, now)) return;
  await tx`insert into pair_failures (bucket, at_ms) values (${bucket(address)}, ${now})`;
}

/**
 * One more wrong pairing code for the team this hour. True once the team is past TEAM_MAX_FAILURES: its count stops
 * there (one row, never more), and the code that reaches it tells the team's owners.
 */
export async function teamFailed(tx: Tx, now: number): Promise<boolean> {
  const window = Math.floor(now / TEAM_WINDOW_MS) * TEAM_WINDOW_MS;
  await tx`delete from pair_wrong_codes where window_ms < ${window}`;
  const [row] = await tx<{ count: number }[]>`
    insert into pair_wrong_codes (window_ms, count) values (${window}, 1)
    on conflict (team_id, window_ms) do update set count = pair_wrong_codes.count + 1
      where pair_wrong_codes.count < ${TEAM_MAX_FAILURES}
    returning count`;
  if (row === undefined) return true;
  if (row.count === TEAM_MAX_FAILURES) {
    await append(tx, { now: () => now }, {
      at: isoMs(now),
      type: "pair.wrong_codes",
      summary: `${TEAM_MAX_FAILURES} wrong pairing codes reached this workspace within the hour: more are answered "too many" until it ends, and a right code still pairs`,
      data: { count: TEAM_MAX_FAILURES, windowStart: isoMs(window) },
    });
  }
  return false;
}
