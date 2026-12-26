// What of GitHub an export or an import carries between the cloud and a hub (src/transfer): none of the App. A hub's
// App is its admin's own and the cloud's is fleetd's: neither goes to the other,
// nor do people's connections, whose tokens only that App renews. The installations bound here are the cloud's
// alone. So after either, GitHub is connected again: an owner installs the App there, and each person connects.
import type { Tx } from "../area.ts";
import { settingsPath } from "../settings_path.ts";

/** The hub's tables of GitHub that neither an export nor an import carries. */
export const NOT_CARRIED: readonly string[] = ["github_app", "github_accounts"];

/** The export's line for what it leaves of GitHub; none when the team had nothing of it. */
export async function exportLines(tx: Tx): Promise<string[]> {
  const [n] = await tx<{ installs: string; accounts: string }[]>`
    select (select count(*) from github_installations) as installs, (select count(*) from github_accounts) as accounts`;
  if (Number(n?.installs ?? 0) + Number(n?.accounts ?? 0) === 0) return [];
  return ["GitHub: fleetd's GitHub App and the connections to it stay in the cloud. On the self-hosted workspace, set up its own GitHub App, and each person connects their GitHub again"];
}

/** The import's line for what it leaves of GitHub, from the file's row counts; none when it had none. */
export function importLines(tables: readonly { name: string; rows: number }[]): string[] {
  const rows = tables.filter((t) => NOT_CARRIED.includes(t.name)).reduce((n, t) => n + t.rows, 0);
  if (rows === 0) return [];
  return [`GitHub: the self-hosted workspace's own GitHub App and people's connections to it don't come into the cloud. An owner installs fleetd's GitHub App (${settingsPath("Connections")}), and each person connects their GitHub again`];
}
