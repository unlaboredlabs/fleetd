// What a host that just started reads before anyone asks it: the snapshot, the status and the board of the teams whose apps are open.
//
// A release starts every host anew, each with nothing kept: no statement prepared on its connections
// (src/kept_connections.ts), and none of a team's rows in memory (src/kept_rows.ts). Without warming, the first app
// to arrive asks for both at once and waits for all cold statement prepares and row loads. An app comes seconds to
// minutes after startup, so each kept connection reads them first, as the person whose app is open longest.
import { type Caller, failure, perInstance, refusal, type Service } from "../area.ts";
import { getKey } from "../keys/index.ts";

/** What an app asks for as it opens, and again on every change. */
const TOOLS = ["fleetd_status", "status_get", "orders_board"];
/** The teams read for at most: each is read on every kept connection. */
const TEAMS = 8;

/** A person of each team with an app open on any instance. Their key is only what the read is asked as: its answer goes nowhere. */
async function openTeams(service: Service): Promise<{ team: string; caller: Caller }[]> {
  const found: { team: string; caller: Caller }[] = [];
  // An open app keeps its team awake (src/awake.ts).
  const awake = await service.db.sql<{ team_id: string }[]>`select team_id from team_awake where until > now() order by until desc`;
  for (const { team_id: team } of awake) {
    if (found.length === TEAMS) break;
    if (refusal(service, team, { kind: "job" })) continue;
    const caller = await service.db.transaction(team, async (tx) => {
      const [open] = await tx<{ subject: string }[]>`
        select c.subject from connections c join agent_keys k on k.key_id = c.subject
        where c.kind = 'app' and k.kind = 'human' and k.revoked_ms is null order by c.connected_at limit 1`;
      return open && (await getKey(tx, open.subject));
    });
    if (caller) found.push({ team, caller });
  }
  return found;
}

const begun = perInstance(() => ({ is: false }));

/** Reads them on every kept connection, once an instance. Never throws. */
export async function readOpened(service: Service): Promise<void> {
  if (begun(service).is) return;
  begun(service).is = true;
  try {
    const open = await openTeams(service);
    if (open.length === 0) return;
    for (const tool of TOOLS) {
      service.db.warm(tool, async () => {
        for (const { team, caller } of open) await service.call(team, caller, tool, {});
      });
    }
  } catch (error) {
    console.warn(`app: the open apps' status and board weren't read at the start: ${failure(error)}`);
  }
}
