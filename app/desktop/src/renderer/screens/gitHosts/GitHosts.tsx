// GitCafe and Origin in Settings › Connections, after GitHub's: a card each, whose page (HostPage.tsx) connects, tests and
// disconnects the workspace's own app there. The card's control is the way to connect: here it opens the guide, for an
// app the admin makes. Nothing shows where the hub has no such app to set up (useHostApps.ts).
import { useState } from "react";
import type { HostApp, HostAppHost } from "../../../shared/contracts";
import { useToolQuery } from "../../src/data/react";
import { Button, Text } from "../../ui";
import { ListDetail } from "../settings/ListDetail";
import { SettingsList, SettingsListRow, SettingsRow, SettingsSection } from "../settings/parts";
import { HostPage, type Ended } from "./HostPage";
import { APP_HOSTS, cardOf, hostName } from "./model";
import { useHostApps } from "./useHostApps";

export function GitHosts() {
  const apps = useHostApps();
  if (apps === undefined) return null;
  return APP_HOSTS.map((host) => <HostCard key={host} host={host} app={apps.find((a) => a.host === host)} />);
}

function HostCard({ host, app }: { host: HostAppHost; app: HostApp | undefined }) {
  const name = hostName(host);
  const repos = useToolQuery("host_app_repos", { host }, { enabled: app?.state === "connected" });
  const reach = app?.state === "connected" ? repos.data : undefined;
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
      </SettingsSection>
      <ListDetail
        back="Connections"
        onBack={() => setOpen(false)}
        detail={open ? { title: name, screen: `settings.hub.${host}`, children: <HostPage host={host} app={app} repos={reach} ended={ended} onEnded={setEnded} /> } : null}
      />
    </>
  );
}
