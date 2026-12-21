// Each person's 1Password service account token (D235). The token comes
// sealed to each machine's box key; the hub relays each box to its node and keeps only the fingerprint it answers
// (`onepassword_tokens`), never a box or the token.
//
// At a launch the hub names the person whose work it is (`forTask`, `forLead`: the Claude accounts' rule) when they
// saved a token; the node gives their token to the session's fill_credential when its project and order have no
// `OP_SERVICE_ACCOUNT_TOKEN` of their own.
import type { OnePasswordToken } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { startedBy } from "../claude_accounts/index.ts";
import { linked, nodeCan, sessionCall } from "../link/node_port.ts";
import type { HubDb } from "../store/db.ts";
import { CAP_ONEPASSWORD } from "./caps.ts";

export { CAP_ONEPASSWORD, CAP_ONEPASSWORD_CARDS } from "./caps.ts";

/** The person's saved token, as the tools show it. */
export function token(db: HubDb, person: string): OnePasswordToken | undefined {
  const row = db.conn.query<{ data: string }, [string]>("SELECT data FROM onepassword_tokens WHERE person_id = ?").get(person);
  if (!row) return undefined;
  try {
    return JSON.parse(row.data) as OnePasswordToken;
  } catch {
    return undefined;
  }
}

/** Every person's saved token in one query. */
export function allTokens(db: HubDb): Map<string, OnePasswordToken> {
  const out = new Map<string, OnePasswordToken>();
  for (const row of db.conn.query<{ person_id: string; data: string }, []>("SELECT person_id, data FROM onepassword_tokens").all()) {
    try {
      out.set(row.person_id, JSON.parse(row.data) as OnePasswordToken);
    } catch {
      // ignore malformed row
    }
  }
  return out;
}

export function putToken(db: HubDb, person: string, t: OnePasswordToken): void {
  db.conn
    .query("INSERT INTO onepassword_tokens (person_id, data) VALUES (?, ?) ON CONFLICT (person_id) DO UPDATE SET data = excluded.data")
    .run(person, JSON.stringify(t));
}

export function removeToken(db: HubDb, person: string): void {
  db.conn.query("DELETE FROM onepassword_tokens WHERE person_id = ?").run(person);
}

/** The person whose token a task of `order`, launched on `machine`, falls back on: whoever started the order. */
export function forTask(db: HubDb, order: string | undefined, machine: string): string | undefined {
  if (order === undefined) return undefined;
  try {
    const started = startedBy(db, order);
    if (started === undefined) return undefined;
    const active = db.conn.query<{ x: number }, [string]>("SELECT 1 AS x FROM people WHERE person_id = ? AND removed_ms IS NULL").get(started);
    if (!active) return undefined;
    const held = token(db, started);
    return held?.sealedOn.some((s) => s.machineId === machine) ? started : undefined;
  } catch {
    return undefined;
  }
}

/** The node can take the token: online and new enough. */
export const ready = (hub: Hub, m: string) => linked(hub, m) && nodeCan(hub, m, CAP_ONEPASSWORD);

/** Each online node of `machines` forgets the person's token. */
export async function forget(hub: Hub, person: string, machines: string[]): Promise<void> {
  await Promise.all(
    machines.map(async (m) => {
      if (!ready(hub, m)) return;
      try {
        await sessionCall(hub, m, { op: "onepassword_token", personId: person });
      } catch (e) {
        console.warn(`1Password token of ${person} not forgotten on ${m}:`, (e as Error).message);
      }
    }),
  );
}

/** Forgets a removed person's token everywhere (`person_remove`). */
export async function forgetPerson(hub: Hub, person: string): Promise<void> {
  const held = token(hub.db, person);
  if (!held) return;
  await forget(hub, person, held.sealedOn.map((s) => s.machineId));
  try {
    removeToken(hub.db, person);
  } catch (e) {
    console.warn(`a removed person's 1Password token not removed (${person}):`, e);
  }
}
