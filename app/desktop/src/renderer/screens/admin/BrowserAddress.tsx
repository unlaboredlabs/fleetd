// Settings › Workspace › Browser address on a fleetd cloud workspace, for its owners and admins (the workspace refuses
// anyone else): where the browsers of its sessions on fleetd's computers go out. Off (the computers' own addresses, by
// default), Through my computer (one of the workspace's own machines, while it's online, so sites see its home
// address), or My own proxy (a URL an admin pastes, sealed in main to the workspace's key: shared/browserAddress.ts,
// main/secret.ts). Under the choice, how they go out now: the address sites see, and why they can't while they can't
// (the machine is offline), when browser sessions fail rather than go out from the computers' own address. A
// self-hosted workspace has no such page: its browsers run on its own machines.
import { useEffect, useState } from "react";
import type { BrowserEgressState } from "../../../shared/contracts";
import { choiceOf, EGRESS_CHOICES, type EgressChoice, nowLine, proxyShown, proxyUrlProblem } from "../../../shared/browserAddress";
import { CallError } from "../../src/data/queries";
import { lacksTool } from "../../src/data/errors";
import { useDataLayer, useHub, useToolQuery } from "../../src/data/react";
import { Button, SecretInput, Select, Text } from "../../ui";
import { useNow } from "../live";
import { navigate } from "../shell/navigation";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { GroupNote, PageHead, SettingsRow, SettingsSection } from "../settings/parts";
import { whenText } from "./auditModel";
import s from "../settings/settings.module.css";

const noInput = {};

export function BrowserAddress() {
  const hub = useHub();
  const read = useToolQuery("browser_egress_get", noInput, { enabled: hub.cloud === true });
  // A link here on a self-hosted workspace lands on People: its browsers run on its own machines.
  useEffect(() => {
    if (hub.cloud !== true) navigate({ id: "settings", tab: "hub.people", at: hub.id }, { replace: true });
  }, [hub.cloud, hub.id]);
  if (hub.cloud !== true) return null;
  return (
    <div className={s.scroll} data-screen="settings.hub.browser">
      <div className={s.column}>
        <PageHead title="Browser address" />
        <Text tone="quiet">
          Websites see the address your agents' browsers connect from. fleetd's computers change address, so sites may ask you to sign in again or show
          captchas. Send browser traffic through your own computer or proxy instead, and sites always see the same address. Only browser traffic goes this way.
        </Text>
        {read.isPending ? (
          <SettingsSection>
            <GroupNote>Loading…</GroupNote>
          </SettingsSection>
        ) : read.isError ? (
          <SettingsSection>
            {read.error instanceof CallError && lacksTool(read.error.error) ? (
              <GroupNote>This workspace can't send browser traffic through another address yet.</GroupNote>
            ) : (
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
            )}
          </SettingsSection>
        ) : (
          <Body state={read.data} />
        )}
      </div>
    </div>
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
  return (
    <>
      <SettingsSection title="Browser traffic">
        <SettingsRow
          title="Send browser traffic through"
          line="For agents on fleetd's computers. Agents on your own computers always use their own address."
          control={
            <Select
              aria-label="Send browser traffic through"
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
            <GroupNote>This workspace has none of your own computers yet: add one in Settings › Workspace › Machines, then choose it here.</GroupNote>
          ) : (
            <SettingsRow
              title="Computer"
              line="Sites see this computer's address. Keep it online: while it's offline, agents can't open a browser."
              control={
                <Select
                  aria-label="Computer to send browser traffic through"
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
      </SettingsSection>
      <SettingsSection title="Right now">
        <SettingsRow
          title="Address sites see"
          line={state.problem ?? nowLine(state)}
          lineTone={state.problem === undefined ? "quiet" : "danger"}
          control={
            <Text mono data-egress-address="">
              {state.address ?? "—"}
            </Text>
          }
        />
        {state.changedAt === undefined ? null : (
          <SettingsRow title="Last changed" line={`${whenText(state.changedAt, now)}${state.changedBy === undefined ? "" : ` by ${state.changedBy}`}`} />
        )}
      </SettingsSection>
    </>
  );
}
