// Settings › Hub › Machines: the hub's machines in one group, each row opening its page (what is wrong with it, what
// it is for, its agents and screens, Repair and Remove) from anywhere on the row, which a trailing chevron marks. Its
// state is the dot before its name, as every place on the page has one, and the row's end says it in a few words: what
// runs there now, or what is wrong (offline since when, claude logged out), in the dot's colour. A role other than the
// usual both is a quiet word beside its name. A search for a machine's role, screens or max agents
// lands on this list, since each is on a machine's own page. With none yet, the group holds Add machine itself.
// Projects the hub still lists from a machine it no longer has (removed before its rows were forgotten) are listed
// under them, each with Remove, which only forgets the project in fleetd (RemoveProjectDialog).
import { Plus } from "lucide-react";
import type { RefCallback } from "react";
import type { Machine } from "../../../shared/contracts";
import { useData, useNoOwnMachine, useToolQuery } from "../../src/data/react";
import { selectMachines, selectNotLive } from "../../src/data/selectors";
import { known } from "../../src/data/store";
import { Button, Text, Truncate } from "../../ui";
import { useNow } from "../live";
import { machineOrder } from "../projects/machineText";
import { roleWord } from "../settings/machinesModel";
import { loadWords, machineMark } from "../settings/placesModel";
import { useReveal } from "../settings/search";
import { GroupNote, SettingsList, SettingsListRow, SettingsSection } from "../settings/parts";
import { needsOf } from "./machines";
import { useServes } from "./role";
import a from "./admin.module.css";
import { useHref } from "../shell/navigation";
import g from "../settings/groups.module.css";

const noInput = {};

const allChecks = {};

/** The team's computers, in the list's order; undefined until known. The hub's runner for hosted sandboxes is none (its
 * providers are listed with them). */
export const useTeamMachines = (): Machine[] | undefined => {
  const views = useData(selectMachines);
  const all = views?.map((v) => v.machine).filter((m) => m.runner !== true);
  return all === undefined ? undefined : [...all].sort(machineOrder);
};

/** Add machine, in words beside its plus, as the page's other buttons (Connect) are. */
export function AddMachineButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean | undefined }) {
  return (
    <Button icon={<Plus aria-hidden />} disabled={disabled} onClick={onClick}>
      Add machine
    </Button>
  );
}

/** `onAdd`: opens Add machine, from the empty list's own button. */
export function MachineList({ onAdd }: { onAdd?: () => void }) {
  const href = useHref();
  // As the hub last checked them, and as a machine's page reads them: a check that failed is the row's dot.
  // fleetd cloud runs no doctor: no checks to read there.
  const checks = useToolQuery("doctor_list", allChecks, { enabled: useServes("doctor_list") }).data?.checks;
  const roles = useToolQuery("machine_roles", noInput).data?.machines;
  const notLive = useData(selectNotLive);
  const slots = useData((st) => (known(st) ? (st.live.slots ?? st.slots) : undefined));
  const nowMs = useNow(true, 60_000);
  const machines = useTeamMachines();
  const ours = useNoOwnMachine();
  // With none yet, a search for "add machine" lands on the empty list's own button.
  const noneRef = useReveal<HTMLDivElement>("hub.add-machine");
  const rolesRef = useReveal<HTMLElement>("hub.roles");
  const screensRef = useReveal<HTMLElement>("hub.screens");
  const capsRef = useReveal<HTMLElement>("hub.caps");
  const marked: RefCallback<HTMLElement> = (el) => {
    rolesRef.current = el;
    screensRef.current = el;
    capsRef.current = el;
  };
  return (
    <>
      <div ref={marked} tabIndex={-1} className={a.revealed}>
        <SettingsSection>
          {notLive && machines !== undefined ? <GroupNote>Not live: reconnecting</GroupNote> : null}
          {machines === undefined ? (
            <GroupNote>Loading…</GroupNote>
          ) : machines.length === 0 ? (
            <div ref={noneRef} className={a.none} data-machines-none="">
              <Text tone="quiet">{ours ? "None of your own" : "No machines yet"}</Text>
              {onAdd === undefined ? null : <AddMachineButton onClick={onAdd} />}
            </div>
          ) : (
            <SettingsList label="Machines">
              {machines.map((m) => {
                const needs = needsOf(m, checks, nowMs);
                const role = roles?.find((r) => r.machineId === m.machineId);
                const share = role === undefined || role.roles.includes("agents") ? slots?.perMachine?.find((x) => x.machineId === m.machineId) : undefined;
                const screens = role !== undefined && (role.roles.includes("sessions") || role.mac !== undefined) ? role.sessionsLive : undefined;
                const mark = machineMark(m.status, needs);
                return (
                  <SettingsListRow
                    key={m.machineId}
                    label={m.name}
                    name={m.name}
                    mark={mark}
                    markLabel={needs ?? "Online"}
                    meta={roleWord(role)}
                    controls={
                      <span className={g.state}>
                        <Truncate size="sm" expand="none" tone={mark === "ready" ? "quiet" : "warning"}>
                          {needs ?? loadWords({ agents: share?.running, screens, diskRoom: share?.diskRoom })}
                        </Truncate>
                      </span>
                    }
                    open={{ href: href({ id: "settings", tab: "hub.machines", machine: m.machineId }) }}
                    data={{ "data-machine": m.status }}
                  >
                    {m.machineId === m.name ? null : (
                      <Text size="sm" tone="quiet">
                        {m.machineId}
                      </Text>
                    )}
                  </SettingsListRow>
                );
              })}
            </SettingsList>
          )}
        </SettingsSection>
      </div>
    </>
  );
}
