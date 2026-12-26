// A deleted bot's variables go with it (project_lead/erase.ts): a variable belongs to one bot.
import type { Database } from "bun:sqlite";
import type { ProjectRef } from "../../shared/contracts.ts";

/**
 * What a delivery is recorded under once its variable's item is gone with its bot: this, then the variable's name. The
 * machine's next pass takes the variable back from that target by it (deliver.ts).
 */
export const GONE = "gone:";

/**
 * Deletes bot `r`'s variables and its orders', the trash too, with every other vault item of its own, and the record
 * of what its own file and its orders' held on its machine, of any bot's variable: they went with its folder. What
 * another file or order holds of one of its variables, shared with that bot or reaching it through a repo they both
 * hold, stays on record under the variable's name (GONE) until that machine's pass takes it back there, with the
 * fingerprint of every value on record for that name there. The machines with such a record, each owed a pass.
 */
export function botGone(c: Database, r: ProjectRef): string[] {
  const [m, p] = [r.machineId, r.projectId];
  c.query("DELETE FROM vault_deliveries WHERE machine_id = ?1 AND (target = 'project:' || ?2 OR substr(target, 1, length(?2) + 7) = 'order:' || ?2 || '/')").run(m, p);
  const held = c
    .query<{ item_id: string; machine_id: string; target: string; version: number; fingerprint: string | null; at_ms: number; env_name: string | null }, [string, string]>(
      `SELECT d.item_id, d.machine_id, d.target, d.version, d.fingerprint, d.at_ms, i.env_name
         FROM vault_deliveries d JOIN vault_items i ON i.item_id = d.item_id WHERE i.machine_id = ? AND i.project_id = ?`,
    )
    .all(m, p);
  const machines = new Set<string>();
  for (const d of held) {
    const at = d.target.indexOf(":");
    const kind = d.target.slice(0, at);
    if (d.env_name === null || (kind !== "project" && kind !== "order")) continue;
    const was = c
      .query<{ fingerprint: string | null }, [string, string, string]>("SELECT fingerprint FROM vault_deliveries WHERE item_id = ? AND machine_id = ? AND target = ?")
      .get(GONE + d.env_name, d.machine_id, d.target);
    c.query(
      `INSERT INTO vault_deliveries (item_id, machine_id, target, version, fingerprint, at_ms, error) VALUES (?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT (item_id, machine_id, target) DO UPDATE SET fingerprint = excluded.fingerprint`,
    ).run(GONE + d.env_name, d.machine_id, d.target, d.version, was ? both(kind, was.fingerprint, d.fingerprint) : d.fingerprint, d.at_ms);
    machines.add(d.machine_id);
  }
  c.query("DELETE FROM vault_deliveries WHERE item_id IN (SELECT item_id FROM vault_items WHERE machine_id = ? AND project_id = ?)").run(m, p);
  c.query("DELETE FROM vault_items WHERE machine_id = ? AND project_id = ?").run(m, p);
  return [...machines];
}

/**
 * The fingerprints two deliveries of one name to one target have on record, space-separated as a delivery's own are
 * (deliver.ts `unsure`). None on record is a value a bot's file may hold unanswered, which stays unknown, and nothing
 * an order's file was given.
 */
function both(kind: string, a: string | null, b: string | null): string | null {
  if (kind === "project" && (a === null || b === null)) return null;
  const prints = new Set(`${a ?? ""} ${b ?? ""}`.split(" ").filter((x) => x !== ""));
  return prints.size > 0 ? [...prints].join(" ") : null;
}
