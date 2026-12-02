// Settings › Workspace › Machines' Where the workspace listens: the address devices and machines reach the workspace
// at, read-only, with the one way to change it, which is `fleetd init --listen` on the workspace's own machine. Both
// are the workspace's words, from its setup step `address` (setup_list), so the guide and this row say the same; a
// warning its checks found (plain HTTP on a network) shows under it. A fleetd cloud team, which serves no setup steps,
// has no row: its address is the cloud's.
import type { SetupValue } from "../../../shared/contracts";
import { Text } from "../../ui";
import { useHub, useToolQuery } from "../../src/data/react";
import { useLive } from "../settings/hub";
import { SettingsRow, SettingsSection } from "../settings/parts";
import { useServes } from "./role";

const noInput = {};

/** The address among the step's values: the one to read, not words or a command. */
export const addressOf = (values: ReadonlyArray<SetupValue>): SetupValue | undefined => values.find((v) => v.plain !== true && v.command !== true && v.filled !== true);

export function ListenRow() {
  const live = useLive();
  const cloud = useHub().cloud === true;
  const served = useServes("setup_list") && !cloud;
  const steps = useToolQuery("setup_list", noInput, { enabled: served && live });
  const step = served ? steps.data?.steps.find((st) => st.id === "address") : undefined;
  const address = step === undefined ? undefined : addressOf(step.parts.flatMap((p) => p.values ?? []));
  if (step === undefined || address === undefined) return null;
  const look = step.status === "look" && step.said !== undefined;
  return (
    <SettingsSection reveal="hub.listen">
      <SettingsRow
        title={step.title}
        line={look ? step.said : address.value}
        lineTone={look ? (step.failing === true ? "danger" : "warning") : undefined}
        data={{ "data-row": "listen", "data-status": step.status }}
      >
        {look ? (
          <Text as="p" size="sm">
            {address.value}
          </Text>
        ) : null}
        {address.note === undefined ? null : (
          <Text as="p" size="sm" tone="quiet">
            {address.note}
          </Text>
        )}
      </SettingsRow>
    </SettingsSection>
  );
}
