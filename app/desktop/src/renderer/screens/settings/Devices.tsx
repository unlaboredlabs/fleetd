// Your devices, on Settings › You › Hubs & devices: the devices signed in as you on each hub, and Open on your phone, the
// same dialog as your menu's (shell/PhoneDialog.tsx), for the workspace it stands beside: once the phone is in (its
// key.paired event refetches people_list), it joins the list. Each other device has Sign out (device_revoke, once
// confirmed): its key stops working at once. The hub says which device this app is (people_list's thisDevice), and that
// one has none: signing it out would cut this app off.
import { useState } from "react";
import type { AgentKeyInfo } from "../../../shared/contracts";
import { Button, Dialog, Text } from "../../ui";
import { HubScope, useHubs } from "../../src/data/react";
import { usePeople } from "../admin/usePeople";
import { onWeb } from "../../src/web";
import { when } from "../live/when";
import { PhoneDialog } from "../shell/PhoneDialog";
import { deviceLine, SIGN_OUT_LINE, yourDevices } from "./devicesModel";
import { errorText, useHubCall, useLive, useRefetch } from "./hub";
import { GroupNote, SettingsList, SettingsListRow, SettingsSection } from "./parts";
import s from "./settings.module.css";

/** Each paired hub's part of You › Hubs & devices: its list and Open on your phone, the hub named when there are several. */
export function DevicesSettings() {
  const hubs = useHubs();
  return (
    <>
      {hubs.map((hub) => (
        <HubScope key={hub.id} hub={hub}>
          <YourDevices title={hubs.length === 1 ? "Your devices" : `Your devices on ${hub.label}`} reveal={hubs.length === 1 ? "devices.pair" : `devices.${hub.id}`} />
        </HubScope>
      ))}
    </>
  );
}

function YourDevices({ title, reveal }: { title: string; reveal: string }) {
  const live = useLive();
  const read = usePeople();
  const [phone, setPhone] = useState(false);
  const [signingOut, setSigningOut] = useState<AgentKeyInfo | null>(null);
  // Day-grained, so the time the page opened is close enough.
  const [now] = useState(() => Date.now());
  const devices = yourDevices(read.data);
  const here = read.data?.thisDevice;
  return (
    <SettingsSection
      title={title}
      reveal={reveal}
      hint="The apps signed in as you. Each one can do anything you can on this workspace."
      aside={
        <Button size="sm" disabled={!live} onClick={() => setPhone(true)}>
          Open on your phone
        </Button>
      }
    >
      <PhoneDialog open={phone} onClose={() => setPhone(false)} />
      {read.error ? (
        <GroupNote tone="danger">{`Couldn't read your devices: ${errorText(read.error)}`}</GroupNote>
      ) : read.data === undefined ? (
        <GroupNote>Loading…</GroupNote>
      ) : devices.length === 0 ? (
        <GroupNote>No device is signed in as you.</GroupNote>
      ) : (
        <SettingsList label="Your devices">
          {devices.map((d) => (
            <DeviceRow
              key={d.keyId}
              device={d}
              here={d.keyId === here}
              now={now}
              onSignOut={here === undefined || d.keyId === here ? undefined : () => setSigningOut(d)}
            />
          ))}
        </SettingsList>
      )}
      <SignOutDialog device={signingOut} onClose={() => setSigningOut(null)} />
    </SettingsSection>
  );
}

function DeviceRow({
  device: d,
  here,
  now,
  onSignOut,
}: {
  device: AgentKeyInfo;
  here: boolean;
  now: number;
  onSignOut: (() => void) | undefined;
}) {
  const live = useLive();
  return (
    <SettingsListRow
      name={d.name}
      label={d.name}
      meta={here ? (onWeb() ? "this browser" : "this computer") : undefined}
      controls={
        onSignOut === undefined ? undefined : (
          <Button size="sm" variant="ghost" disabled={!live} onClick={onSignOut}>
            Sign out
          </Button>
        )
      }
    >
      <Text size="sm" tone="quiet">
        {deviceLine(d, (iso) => when(iso, now))}
      </Text>
    </SettingsListRow>
  );
}

/** Asks before signing a device out: it stops working on this hub at once, until it is paired again. */
function SignOutDialog({ device, onClose }: { device: AgentKeyInfo | null; onClose: () => void }) {
  const call = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const name = device?.name ?? "";
  const close = () => {
    setError(undefined);
    onClose();
  };
  const signOut = () => {
    if (device === null) return;
    setBusy(true);
    setError(undefined);
    call("device_revoke", { keyId: device.keyId })
      .then(() => {
        refetch(["people_list"]);
        close();
      })
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false));
  };
  return (
    <Dialog
      open={device !== null}
      onOpenChange={(open) => !open && close()}
      title={`Sign out ${name}?`}
      description={SIGN_OUT_LINE}
      footer={
        <>
          {error === undefined ? null : (
            <p role="alert" className={s.alertLine}>
              <Text size="xs" tone="danger">
                {error}
              </Text>
            </p>
          )}
          <Button onClick={close}>Cancel</Button>
          <Button variant="danger" disabled={busy} onClick={signOut}>
            {`Sign out ${name}`}
          </Button>
        </>
      }
    />
  );
}
