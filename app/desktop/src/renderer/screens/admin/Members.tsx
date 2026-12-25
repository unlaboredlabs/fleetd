// Settings › Workspace › People as a member sees it: everyone's name and role, read only, and what the member's own work
// spent, nobody else's. The workspace keeps to that itself: people_list gives a member no one else's devices and no
// invites, workspace_usage only their own counts, and Billing only their own spend. Owners and admins get People.tsx.
import { useMemo } from "react";
import type { Person } from "../../../shared/contracts";
import { limitLine } from "../../../shared/billing";
import { Avatar, Text } from "../../ui";
import { useToolQuery } from "../../src/data/react";
import { viewerZone } from "../factory/filters";
import { errorText, useShown } from "../settings/hub";
import { PageHead, SettingsList, SettingsListRow, SettingsRow, SettingsSection } from "../settings/parts";
import { useLimits } from "./Limits";
import { peopleRows, roleWord } from "./model";
import { NOT_A_BILL, valueOf } from "./UsageTokens";
import { usePeople } from "./usePeople";
import s from "../settings/settings.module.css";

export function Members({ me }: { me: Person | undefined }) {
  const shown = useShown();
  const read = usePeople();
  return (
    <div className={s.scroll} data-screen="settings.hub.members">
      <div className={s.column}>
        <PageHead title="People" />
        {!shown ? (
          <Text tone="quiet">Connect to a workspace to see this.</Text>
        ) : read.error ? (
          <Text tone="danger">{`Couldn't read the people: ${errorText(read.error)}`}</Text>
        ) : read.data === undefined ? (
          <Text tone="quiet">Loading…</Text>
        ) : (
          <>
            <SettingsSection title="Members" hint="Owners and admins invite people and change roles.">
              <SettingsList label="People">
                {peopleRows(read.data, me).map(({ person, you }) => (
                  <SettingsListRow
                    key={person.personId}
                    label={person.name}
                    icon={<Avatar name={person.name} size={28} />}
                    name={person.name}
                    meta={you ? "You" : undefined}
                    controls={<Text tone="quiet">{roleWord(person.role)}</Text>}
                  />
                ))}
              </SettingsList>
            </SettingsSection>
            {me === undefined ? null : <OwnSpending me={me} />}
          </>
        )}
      </div>
    </div>
  );
}

/** Nothing on a workspace that doesn't tell a member theirs (one from before it did). */
function OwnSpending({ me }: { me: Person }) {
  const tz = useMemo(() => viewerZone(), []);
  const usage = useToolQuery("workspace_usage", { days: 30, tz });
  const limits = useLimits();
  const computers = limits?.limits.members.find((m) => m.personId === me.personId);
  const mine = usage.data?.members.find((m) => m.person.personId === me.personId);
  if (computers === undefined && usage.data === undefined) return null;
  return (
    <SettingsSection title="Your spending" hint="Only you and the workspace's owners and admins see this.">
      {computers === undefined || limits === undefined ? null : (
        <SettingsRow title="fleetd's computers" control={<Text>{limitLine(computers, limits.state.currency)}</Text>} />
      )}
      {usage.data === undefined ? null : (
        <SettingsRow
          title="Token value"
          hint={NOT_A_BILL}
          control={<Text>{usage.data.tokensPending === true ? "Still adding up" : `${valueOf(mine?.counts.tokens) || "$0.00"} in the last 30 days`}</Text>}
        />
      )}
    </SettingsSection>
  );
}
