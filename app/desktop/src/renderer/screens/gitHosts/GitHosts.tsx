// Settings › Connections. A self-hosted workspace sets up its own app on each host. A cloud team can install
// fleetd's app on just the hosts its service offers.
import { useEffect, useState } from "react";
import type { HostApp, HostAppHost } from "../../../shared/contracts";
import { CallError } from "../../src/data/queries";
import { useCloudTeam, useHub, useToolQuery } from "../../src/data/react";
import { onWeb } from "../../src/web";
import { Button, Text } from "../../ui";
import { ListDetail } from "../settings/ListDetail";
import { errorText } from "../settings/hub";
import { revealNext } from "../settings/reveal";
import { Notice, SettingsList, SettingsListRow, SettingsRow, SettingsSection } from "../settings/parts";
import { HostPage, type Ended } from "./HostPage";
import { APP_HOSTS, cardOf, hostName } from "./model";
import { useHostApps } from "./useHostApps";

export function GitHosts() {
  const cloud = useCloudTeam();
  const apps = useHostApps("settings");
  if (apps === undefined) return null;
  if (cloud) return <CloudHosts apps={apps} />;
  return APP_HOSTS.map((host) => <HostCard key={host} host={host} app={apps.find((a) => a.host === host)} />);
}

// The service returns this tab to Connections. The workspace's answer, never a query parameter, says
// whether it is connected and to which account.
function CloudHosts({ apps }: { apps: readonly HostApp[] }) {
  const [back] = useState(() => {
    if (!onWeb()) return null;
    const query = new URLSearchParams(window.location.search);
    for (const host of APP_HOSTS) {
      const result = query.get(host);
      if (result === "installed") return { host, problem: null };
      if (result === "failed") return { host, problem: query.get("why")?.trim().slice(0, 500) || `${hostName(host)} didn't finish connecting. Try again.` };
    }
    return null;
  });
  useEffect(() => {
    if (back === null) return;
    const url = new URL(window.location.href);
    url.searchParams.delete(back.host);
    url.searchParams.delete("why");
    window.history.replaceState(window.history.state, "", url);
    revealNext(`admin.${back.host}`);
  }, [back]);
  return apps.map((app) => {
    const problem = back?.host === app.host ? back.problem : null;
    return app.state === "setup" ? (
      <CloudConnect key={app.host} host={app.host} problem={problem} />
    ) : (
      <HostCard key={app.host} host={app.host} app={app} problem={problem} />
    );
  });
}

function CloudConnect({ host, problem }: { host: HostAppHost; problem: string | null }) {
  const { id } = useHub();
  const name = hostName(host);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(problem);
  const connect = async () => {
    setBusy(true);
    setFailure(null);
    try {
      const out = await window.fleetd.cloud.installHost(id, host);
      if (!out.ok) setFailure(errorText(new CallError(out.failure)));
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsSection title={name} reveal={`admin.${host}`} card data={{ "data-git-host": host, "data-state": "setup" }}>
      <SettingsRow
        title={name}
        line={failure ?? `Choose which ${name} repos your bots can use.`}
        lineTone={failure === null ? "quiet" : "danger"}
        control={
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void connect()}>
            {busy ? "Connecting…" : `Connect ${name}`}
          </Button>
        }
      />
    </SettingsSection>
  );
}

function HostCard({ host, app, problem = null }: { host: HostAppHost; app: HostApp | undefined; problem?: string | null }) {
  const name = hostName(host);
  const cloud = useCloudTeam();
  const list = !cloud && app?.state === "connected";
  const repos = useToolQuery("host_app_repos", { host }, { enabled: list });
  const reach = list ? repos.data : undefined;
  const card = cardOf(host, app, reach);
  const [open, setOpen] = useState(false);
  // How a disconnect ended, said until another app is set up.
  const [ended, setEnded] = useState<Ended | null>(null);
  const [seen, setSeen] = useState(app);
  if (seen !== app) {
    setSeen(app);
    if (seen === undefined) setEnded(null);
    // The hub finished it on its own round, and there is no app left to say how.
    else if (app === undefined && ended === null && seen.state === "disconnecting") {
      setEnded({ said: `This workspace has forgotten its ${name} app and its key.`, uninstallUrl: undefined });
    }
  }
  return (
    <>
      <SettingsSection title={name} reveal={`admin.${host}`} card data={{ "data-git-host": host, "data-state": card.state }}>
        {app === undefined ? (
          <SettingsRow
            title={name}
            line={card.line}
            control={
              <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
                {`Connect ${name}`}
              </Button>
            }
          />
        ) : (
          <SettingsList label={name}>
            <SettingsListRow name={name} label={name} needs={card.needs} open={{ onClick: () => setOpen(true) }}>
              <Text size="sm" tone="quiet">
                {card.line}
              </Text>
            </SettingsListRow>
          </SettingsList>
        )}
        {problem === null ? null : <Notice tone="danger">{problem}</Notice>}
      </SettingsSection>
      <ListDetail
        back="Connections"
        onBack={() => setOpen(false)}
        detail={open ? { title: name, screen: `settings.hub.${host}`, children: <HostPage host={host} app={app} repos={reach} ended={ended} onEnded={setEnded} /> } : null}
      />
    </>
  );
}
