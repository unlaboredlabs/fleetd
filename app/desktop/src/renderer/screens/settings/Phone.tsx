// A Mac's real iPhone, on its page in Hub › Machines (admin/MachinePage.tsx): the switch that lets agents borrow it
// (`mac phone start`), off until an admin turns it on, with what that means in plain words under it; and while it is
// on, its setup as the Mac sees it now (machine_roles' `phone.checks`): plugged in and trusted, Developer Mode, a
// signing team in Xcode (a free Apple account's or a paid team's), agent-device's test runner built. Each step not done
// yet says what to do about it. There is no other fence (no list of apps it may open): the line under the switch says so.
import type { MachinePhone, MachineRolesEntry } from "../../../shared/contracts";
import { GroupNote, SettingsRow, SwitchRow } from "./parts";
import { useMachineSet } from "./Screens";

/** The line under the switch: what turning it on means, read before it is turned on. */
export const PHONE_DISCLAIMER =
  "While an agent holds the phone it can see and use anything on it: its apps, messages, photos and accounts. A spare test phone is best.";

/** The switch, and while it is on, the setup steps and why the phone can't be lent now. */
export function MachinePhoneRows({ machine: m }: { machine: MachineRolesEntry }) {
  const { set, disabled, echo } = useMachineSet("machine_roles_set", m.machineId);
  const phone = m.phone;
  if (phone === undefined) return null;
  return (
    <div data-phone={m.machineId}>
      <SwitchRow
        title="Agents may use an iPhone plugged into this Mac"
        hint="Agents borrow it one at a time to install and test apps on a real phone. The Phone tab beside each bot’s chat shows who holds it, and lets you watch, end a lend or use the phone yourself."
        line={PHONE_DISCLAIMER}
        checked={phone.on}
        disabled={disabled}
        onCheckedChange={(on) => set({ phone: on })}
        data={{ "data-phone-switch": phone.on ? "on" : "off" }}
      />
      {echo}
      {phone.on ? <PhoneChecks phone={phone} /> : null}
    </div>
  );
}

/** Each setup step as the Mac sees it, done or what to do; then why it can't be lent now, if it can't. */
export function PhoneChecks({ phone }: { phone: MachinePhone }) {
  return (
    <>
      {phone.checks.map((c) => (
        <SettingsRow
          key={c.id}
          mark={c.ok ? "ready" : "needs"}
          markLabel={c.ok ? "Done" : "To do"}
          title={c.label}
          line={c.ok ? c.detail : c.fix}
          data={{ "data-phone-check": c.id, "data-ok": String(c.ok) }}
        />
      ))}
      {phone.problem === undefined ? null : <GroupNote tone="warning">{phone.problem}</GroupNote>}
    </>
  );
}
