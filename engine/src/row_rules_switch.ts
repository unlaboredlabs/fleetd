// The row rules (./row_rules.ts) off and on again at once, without a release: every rule asks `fleetd_none_hidden` first,
// and off is that function saying yes. No table is locked and no instance restarts: each statement that starts after it
// goes by the new answer. For whoever runs the database, by the role that owns the tables, when something of fleetd's own
// reads without saying who is looking and gets errors for it.
//
// Off is refused while any bot is limited, since its rows would be everyone's; and no bot can be limited while they are
// off (the trigger on `bot_limits`). So nobody ever sees a bot they weren't meant to by it.
import { SQL } from "bun";

const answering = (body: string) => `CREATE OR REPLACE FUNCTION fleetd_none_hidden() RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$\n  ${body}\n$$`;
/** As the migration that made the rules has it. */
const ON = answering("SELECT coalesce(nullif(current_setting('fleetd.hidden', true), ''), current_setting('fleetd.hidden is missing')) = '{}'");
const OFF = answering("SELECT true");

/** What is in the message of every error for a read that didn't say who is looking: what to look for in a log. */
export const UNSAID = "fleetd.hidden is missing";

/** Turns the rules `on` or `off` in the database at `url`, or only looks, and answers how they are after it. */
export async function rowRules(url: string, to?: "on" | "off"): Promise<"on" | "off"> {
  const sql = new SQL({ url, max: 1 });
  try {
    return await sql.begin(async (tx) => {
      if (to === "on") await tx.unsafe(ON);
      if (to === "off") {
        await tx.unsafe("SET LOCAL lock_timeout = '5s'");
        // Nobody limits a bot between the look and the end: who waits here meets the trigger after it.
        await tx.unsafe("LOCK TABLE bot_limits IN SHARE ROW EXCLUSIVE MODE");
        // Team by team: the owner is held to the team's own rule like everyone.
        await tx.unsafe(`DO $$
          DECLARE t uuid;
          BEGIN
            FOR t IN SELECT team_id FROM teams LOOP
              PERFORM set_config('fleetd.team', t::text, true);
              IF EXISTS (SELECT 1 FROM bot_limits) THEN
                RAISE EXCEPTION 'a bot is limited to chosen people: without the row rules everyone would see it';
              END IF;
            END LOOP;
          END $$`);
        await tx.unsafe(OFF);
      }
      const [row] = await tx<{ on: boolean }[]>`select fleetd_row_rules_on() as on`;
      return row!.on ? "on" : "off";
    });
  } finally {
    await sql.close();
  }
}
