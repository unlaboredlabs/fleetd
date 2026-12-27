// `names_get` (the hub's hub/orders/tools.ts): the titles a list names its agents and orders by (the app's History, a
// long chat), in one read, not a `task_get` or `order_get` for each. One the caller may not read, of another team or of
// no one's is left out, never told apart.
import type { NameOf, NamesGetInput, NamesGetOutput, Workstream } from "fleetd/contracts";
import { shortTitle } from "fleetd/hub/orders/cards";
import { allows, type Caller, numberOf, type Tx } from "../area.ts";

const numbers = (letter: "T" | "W", ids: readonly string[]) => ids.map((id) => numberOf(letter, id)).filter((n) => n !== undefined);

export async function namesGet(tx: Tx, caller: Caller, input: NamesGetInput): Promise<NamesGetOutput> {
  // At most 500 (the input's schema), each found by its table's own key: only the text a title is made of is read back.
  const ids = [...new Set(input.ids)];
  const rows = await tx<{ id: string; machine_id: string; project_id: string; title: string; goal: string | null }[]>`
    select 'T' || n as id, machine_id, project_id, data ->> 'title' as title, null as goal
    from tasks where n = any (${tx.array(numbers("T", ids), "bigint")})
    union all
    select 'W' || n, machine_id, project_id, data ->> 'title', data #>> '{brief,goal}'
    from workstreams where n = any (${tx.array(numbers("W", ids), "bigint")})`;
  const found = new Map(rows.map((row) => [row.id, row]));
  const names: NameOf[] = [];
  for (const id of ids) {
    const row = found.get(id);
    if (!row || !allows(caller, "read", row.machine_id)) continue;
    // An order as its card shows it: by its brief's goal once it has one.
    const title = id.startsWith("W") ? shortTitle({ title: row.title, ...(row.goal === null ? {} : { brief: { goal: row.goal } }) } as Workstream) : row.title;
    names.push({ id, projectRef: { machineId: row.machine_id, projectId: row.project_id }, title });
  }
  return { names };
}
