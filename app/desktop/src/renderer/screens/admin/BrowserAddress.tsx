// Settings › Workspace › Machines › Route browser traffic (#/settings/hub/browser, a part of Machines) on a fleetd cloud
// workspace, for its owners and admins (the workspace refuses anyone else): where the browsers of its sessions on
// fleetd's computers go out. Off (the computers' own addresses, by default), Through one of your computers (one of the
// workspace's own machines, while it's online, so sites see its home address), or Your own proxy (a URL an admin pastes,
// sealed in main to the workspace's key: shared/browserAddress.ts, main/secret.ts). At rest one row, the choice; once
// routed, the address sites see now, and why they can't while they can't (the machine is offline). Nothing shows where it can't be used: a self-hosted
// workspace (its browsers run on its own machines) or a workspace that doesn't serve it yet.
import { useState } from "react";
import type { BrowserEgressState } from "../../../shared/contracts";
import { choiceOf, EGRESS_CHOICES, type EgressChoice, nowLine, proxyShown, proxyUrlProblem } from "../../../shared/browserAddress";
import { CallError } from "../../src/data/queries";
import { lacksTool } from "../../src/data/errors";
import { useDataLayer, useHub, useToolQuery } from "../../src/data/react";
import { Button, SecretInput, Select, Text } from "../../ui";
import { useNow } from "../live";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { Part } from "../settings/Frames";
import { GroupNote, SettingsRow, SettingsSection } from "../settings/parts";
import { whenText } from "./auditModel";
import s from "../settings/settings.module.css";

const noInput = {};

export function BrowserAddress() {
  const hub = useHub();
  const read = useToolQuery("browser_egress_get", noInput, { enabled: hub.cloud === true });
  if (hub.cloud !== true || read.isPending) return null;
  if (read.isError && read.error instanceof CallError && lacksTool(read.error.error)) return null;
  return (
    <Part reveal="hub.browser" screen="settings.hub.browser">
      {read.isError ? (
        <SettingsSection title="Route browser traffic">
          <GroupNote
            tone="danger"
            action={
              <Button size="sm" onClick={() => void read.refetch()}>
                Try again
              </Button>
            }
          >
            {`Couldn't load where browser traffic goes: ${errorText(read.error)}`}
          </GroupNote>
        </SettingsSection>
      ) : (
        <Body state={read.data} />
      )}
    </Part>
  );
}

/** A change, then the read again; `done` once it was taken (the picks on screen give way to what is kept). */
function useChange() {
  const call = useHubCall();
  const refetch = useRefetch();
  const { hub } = useDataLayer();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    void fn()
      .then(() => refetch(["browser_egress_get"]))
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false));
  };
  return {
    busy,
    error,
    off: (done: () => void) =>
      run(async () => {
        await call("browser_egress_set", { mode: "off" });
        done();
      }),
    machine: (machineId: string, done: () => void) =>
      run(async () => {
        await call("browser_egress_set", { mode: "machine", machineId });
        done();
      }),
    proxy: (boxPubKey: string, url: string, done: () => void) =>
      run(async () => {
        const out = await window.fleetd.secret.browserProxy(hub, { boxPubKey, url });
        if (!out.ok) throw new CallError(out.error);
        done();
      }),
  };
}

function Body({ state }: { state: BrowserEgressState }) {
  const change = useChange();
  const now = useNow(true, 60_000);
  const kept = choiceOf(state);
  // The choice and computer on screen: what's kept, until another is picked and not yet saved.
  const [pickedChoice, setPicked] = useState<EgressChoice | null>(null);
  const [pickedMachine, setMachine] = useState<string | null>(null);
  const picked = pickedChoice ?? kept;
  const machine = pickedMachine ?? state.machineId ?? state.machines[0]?.machineId ?? "";
  const [url, setUrl] = useState("");
  const typed = url.trim() === "" ? undefined : proxyUrlProblem(url);
  const saved = () => {
    setPicked(null);
    setMachine(null);
  };
  const pick = (v: EgressChoice) => {
    setPicked(v);
    if (v === "off" && kept !== "off") change.off(saved);
  };
  const machineChanged = kept !== "machine" || machine !== state.machineId;
  // At rest, one row: the choice. What it needs (the computer, the proxy) shows once picked, and where traffic goes
  // now while it goes anywhere but fleetd's own computers, or can't.
  const routed = picked !== "off" || kept !== "off" || state.problem !== undefined;
  return (
    <SettingsSection title="Network">
      <SettingsRow
        title="Route browser traffic"
        hint="Websites see the address your agents' browsers connect from, and fleetd's computers change address, so sites may ask you to sign in again or show captchas. Route it through one of your computers or your own proxy and sites always see the same address. Only agents on fleetd's computers: agents on your own computers always use their own address."
        control={
          <Select
            aria-label="Route browser traffic"
            value={picked}
            options={EGRESS_CHOICES.map((c) => ({ value: c.value, label: c.label }))}
            disabled={change.busy}
            onValueChange={pick}
          />
        }
        data={{ "data-egress-mode": kept }}
      />
      {picked === "machine" ? (
        state.machines.length === 0 ? (
          <GroupNote>This workspace has none of your own computers yet: add one above, then choose it here.</GroupNote>
        ) : (
          <SettingsRow
            title="Computer"
            hint="Sites see this computer's address. Keep it online: while it's offline, agents can't open a browser."
            control={
              <Select
                aria-label="Computer to route browser traffic through"
                value={machine}
                options={state.machines.map((m) => ({ value: m.machineId, label: m.online ? m.name : `${m.name} (offline)` }))}
                disabled={change.busy}
                onValueChange={setMachine}
              />
            }
          >
            {machine === "" || !machineChanged ? null : (
              <div className={s.inline}>
                <Button size="sm" variant="primary" disabled={change.busy} onClick={() => change.machine(machine, saved)}>
                  {change.busy ? "Saving…" : "Save"}
                </Button>
              </div>
            )}
          </SettingsRow>
        )
      ) : null}
      {picked === "proxy" ? (
        <SettingsRow
          title="Proxy URL"
          line={
            kept === "proxy" && state.proxy !== undefined
              ? `Using ${proxyShown(state.proxy)}. Paste a new URL to change it.`
              : "Paste its URL with the user name and password, starting with http://, https:// or socks5://. It's stored encrypted, and its password is never shown again."
          }
        >
          <form
            className={s.inline}
            aria-label="Proxy URL"
            onSubmit={(e) => {
              e.preventDefault();
              if (url.trim() !== "" && typed === undefined)
                change.proxy(state.hubBoxKey, url, () => {
                  setUrl("");
                  saved();
                });
            }}
          >
            <SecretInput mono aria-label="Proxy URL" className={s.keyField} value={url} placeholder="http://user:password@proxy.example.com:8080" disabled={change.busy} onChange={(e) => setUrl(e.target.value)} />
            <Button type="submit" size="sm" variant="primary" disabled={change.busy || url.trim() === "" || typed !== undefined}>
              {change.busy ? "Saving…" : "Save"}
            </Button>
          </form>
          {typed === undefined ? null : (
            <Text size="sm" tone="danger">
              {typed}
            </Text>
          )}
        </SettingsRow>
      ) : null}
      {change.error === null ? null : <GroupNote tone="danger">{change.error}</GroupNote>}
      {routed ? (
        <SettingsRow
          title="Address sites see"
          line={state.problem ?? `${nowLine(state)}${state.changedAt === undefined ? "" : ` Changed ${whenText(state.changedAt, now)}${state.changedBy === undefined ? "" : ` by ${state.changedBy}`}.`}`}
          lineTone={state.problem === undefined ? "quiet" : "danger"}
          control={
            <Text mono data-egress-address="">
              {state.address ?? "—"}
            </Text>
          }
        />
      ) : null}
    </SettingsSection>
  );
}
