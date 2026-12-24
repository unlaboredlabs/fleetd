// The workspace's fleet cap, on Workspace › Machines for an owner or admin: the most agents every bot together runs at
// once, and the top of each bot's Max agents slider (agentsModel's sliderTop). A number and Save, through cap_set's
// `cap` (the self-hosted hub's slots/cap.ts and fleetd cloud's tasks/cap.ts both take it); the hub answers with its
// slot state, which every slider follows at once. A member sees nothing of it: the hub refuses them anyway.
import { useState } from "react";
import type { SlotState } from "../../../shared/contracts";
import { useData } from "../../src/data/react";
import { known } from "../../src/data/store";
import { Button, Input } from "../../ui";
import { useAdministers } from "../admin/role";
import { appliedLine, FLEET_CAP_MAX, fleetCapInput, fleetCapLine, fleetCapValue } from "./agentsModel";
import { errorText, useHubCall, useShown } from "./hub";
import { GroupNote, SettingsRow, SettingsSection } from "./parts";

/** The hub's slot state, as last known; undefined until its first snapshot. */
const useSlots = (): SlotState | undefined => useData((st) => (known(st) ? (st.live.slots ?? st.slots) : undefined));

const HINT = `The most agents all bots together can run at once; no bot's Max agents can go higher. 1 to ${FLEET_CAP_MAX}.`;

/** The fleet cap's section, for an owner or admin; nothing for anyone else. */
export function FleetCap() {
  const administers = useAdministers();
  const shown = useShown();
  const slots = useSlots();
  if (!administers) return null;
  return (
    <SettingsSection reveal="hub.fleet-cap" data={{ "data-fleet-cap": "" }}>
      {shown && slots !== undefined ? <FleetCapRow slots={slots} /> : <GroupNote>{shown ? "Loading…" : "Connect to a workspace to see and change this."}</GroupNote>}
    </SettingsSection>
  );
}

/** The number as typed (the hub's until a person types), Save, and under it what the cap does or what Save did. */
function FleetCapRow({ slots }: { slots: SlotState }) {
  const call = useHubCall();
  const current = fleetCapValue(slots);
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; failed: boolean } | null>(null);
  const text = draft ?? `${current}`;
  const next = fleetCapInput(text);
  const save = () => {
    if (next === null || next === current) return;
    const from = current;
    setBusy(true);
    setSaid(null);
    void call("cap_set", { cap: next })
      .then(
        () => {
          setDraft(undefined);
          setSaid({ text: appliedLine("Max agents for all bots", from, next), failed: false });
        },
        (e: unknown) => setSaid({ text: `Not changed. ${errorText(e)}`, failed: true }),
      )
      .finally(() => setBusy(false));
  };
  const typedWrong = draft !== undefined && next === null;
  const wrong = typedWrong || said?.failed === true;
  const line = typedWrong ? `Type a whole number from 1 to ${FLEET_CAP_MAX}.` : (said?.text ?? fleetCapLine(slots));
  return (
    <SettingsRow
      title="Max agents for all bots"
      hint={HINT}
      line={line === null ? undefined : <span role={wrong ? "alert" : "status"}>{line}</span>}
      lineTone={wrong ? "danger" : "quiet"}
      control={
        <span style={{ display: "flex", gap: "var(--space-2)" }}>
          <Input
            aria-label="Max agents for all bots"
            inputMode="numeric"
            value={text}
            style={{ width: "8ch" }}
            disabled={busy}
            onChange={(e) => {
              setDraft(e.target.value.replace(/\D/gu, "").slice(0, 4));
              setSaid(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") save();
            }}
          />
          <Button
            variant="secondary"
            disabled={busy || next === null || next === current}
            title={busy ? "Saving…" : next === null ? HINT : next === current ? "Change the limit to save it." : undefined}
            onClick={save}
          >
            Save
          </Button>
        </span>
      }
    />
  );
}
