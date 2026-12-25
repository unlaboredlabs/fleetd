// Settings › Workspace › Machines › Share links (#/settings/hub/share, a part of Machines): the switch that lets agents
// and people share a dev server's port as a link only the workspace's signed-in members open, where links live (a
// self-hosted workspace's own wildcard name; the cloud's is its own), and, folded under Open links, every open link with
// Open, Renew and Stop and sharing a port by hand. Renew
// here is a person's, so on fleetd's computers it also keeps the link's computer running to the link's new end.
import { Link2, MonitorPlay } from "lucide-react";
import { useState } from "react";
import type { ShareLink } from "../../../shared/contracts";
import { lacksTool } from "../../src/data/errors";
import { CallError } from "../../src/data/queries";
import { useData, useHub, useNoOwnMachine, useToolQuery } from "../../src/data/react";
import { Button, Input, Select, Text, toast } from "../../ui";
import { toastStopped, untilText, useMachineName, useOpenPreview } from "../chat/blocks/previewLink";
import { errorText, useHubCall, useLive, useRefetch } from "../settings/hub";
import { EmptyState, GroupNote, SettingsList, SettingsListRow, SettingsRow, SettingsSection, SwitchRow } from "../settings/parts";
import { selectMachines } from "../../src/data/selectors";
import { keptRunning } from "../../../shared/providers";

const noInput = {};
const RENEW_MINUTES = 120;

/** Who made a link, in words: a person by name, an agent as one. */
export const madeBy = (l: ShareLink): string => (l.createdBy.kind === "agent" ? "Made by an agent" : `Made by ${l.createdBy.name}`);

export function ShareLinks() {
  const live = useLive();
  const hub = useHub();
  const call = useHubCall();
  const refetch = useRefetch();
  const list = useToolQuery("share_links_list", noInput, { enabled: live });
  const lacks = list.error instanceof CallError && lacksTool(list.error.error);
  const cloud = hub.cloud === true || hub.codePaired === true;
  const act = async (what: string, run: () => Promise<unknown>) => {
    try {
      await run();
      refetch(["share_links_list"]);
    } catch (e) {
      toast({ tone: "danger", title: what, description: errorText(e) });
    }
  };
  const data = list.data;
  const n = data?.links.length ?? 0;
  return (
    <SettingsSection title="Share links" data={data === undefined ? undefined : { "data-share-links": String(n) }}>
      {lacks ? (
        <GroupNote>This workspace has no share links yet: update fleetd on it.</GroupNote>
      ) : list.isLoadingError ? (
        <GroupNote tone="danger">{errorText(list.error)}</GroupNote>
      ) : data === undefined ? (
        <GroupNote>Loading…</GroupNote>
      ) : (
        <>
          <SwitchRow
            title="Allow share links"
            hint="Agents and people can share an app running on a dev server as a link, to open it in a browser or on a phone. Only the workspace's signed-in members can open one, and each link ends after a few hours."
            checked={data.enabled}
            disabled={!live}
            onCheckedChange={(on) => void act(on ? "Share links didn’t turn on" : "Share links didn’t turn off", () => call("share_links_settings_set", { enabled: on }))}
          />
          {cloud ? null : <Address current={data.previewUrl} disabled={!live} save={(url) => act("The address wasn’t saved", () => call("share_links_settings_set", { previewUrl: url }))} />}
          <OpenLinks links={data.links} disabled={!live} act={act} share={data.enabled && data.previewUrl !== undefined} />
        </>
      )}
    </SettingsSection>
  );
}

type Act = (what: string, run: () => Promise<unknown>) => Promise<void>;

/** Open links, folded: the row says how many, and unfolds them with Share a port under them. */
function OpenLinks({ links, disabled, act, share }: { links: readonly ShareLink[]; disabled: boolean; act: Act; share: boolean }) {
  const [open, setOpen] = useState(false);
  const n = links.length;
  // Share a port is for a machine of the team's own; an agent on fleetd's computers shares its own.
  const ours = useNoOwnMachine();
  return (
    <SettingsRow
      title="Open links"
      control={
        <Button variant="secondary" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? "Hide" : n === 0 ? "None" : `${n} open`}
        </Button>
      }
    >
      {open ? (
        <>
          {n === 0 ? <EmptyState icon={<Link2 />} title="No open links. Agents make them as they start dev servers." /> : <LinkList links={links} disabled={disabled} act={act} />}
          {share && !ours ? <SharePort disabled={disabled} act={act} /> : null}
        </>
      ) : null}
    </SettingsRow>
  );
}

function Address({ current, disabled, save }: { current: string | undefined; disabled: boolean; save: (url: string) => Promise<void> }) {
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const value = draft ?? current ?? "";
  return (
    <SettingsRow
      title="Preview address"
      hint="A web address just for share links, where every subdomain reaches this workspace, like https://preview.example.com (it needs a wildcard DNS record and certificate). Don't use the workspace's own address."
      line={current === undefined ? "None yet. Set one before anyone can make links." : undefined}
      lineTone={current === undefined ? "warning" : undefined}
      control={
        <span style={{ display: "flex", gap: "var(--space-2)" }}>
          <Input aria-label="Preview address" mono placeholder="https://preview.example.com" value={value} style={{ width: "34ch" }} disabled={disabled} onChange={(e) => setDraft(e.target.value)} />
          <Button
            variant="secondary"
            disabled={disabled || value === (current ?? "")}
            title={disabled ? "Connect to the workspace first." : value === (current ?? "") ? "Change the preview address to save it." : undefined}
            onClick={() => void save(value).then(() => setDraft(undefined))}
          >
            Save
          </Button>
        </span>
      }
    />
  );
}

function LinkList({ links, disabled, act }: { links: readonly ShareLink[]; disabled: boolean; act: Act }) {
  const call = useHubCall();
  const open = useOpenPreview();
  const machineName = useMachineName();
  return (
    <SettingsList label="Open links" nested>
      {links.map((l) => (
        <SettingsListRow
          key={l.name}
          label={l.label ?? `Port ${l.port}`}
          icon={<MonitorPlay />}
          name={l.label ?? `Port ${l.port}`}
          meta={l.label === undefined ? `on ${machineName(l.machineId)}` : `port ${l.port} on ${machineName(l.machineId)}`}
          data={{ "data-share-link": l.name }}
          controls={
            <>
              <Button variant="secondary" disabled={disabled} onClick={() => void open(l.name).then(toastStopped)}>
                Open
              </Button>
              <Button variant="ghost" disabled={disabled} onClick={() => void act("The link wasn’t renewed", () => call("share_link_renew", { name: l.name, minutes: RENEW_MINUTES }))}>
                Renew
              </Button>
              <Button variant="ghost" disabled={disabled} onClick={() => void act("The link wasn’t stopped", () => call("share_link_revoke", { name: l.name }))}>
                Stop
              </Button>
            </>
          }
        >
          <Text size="sm" tone="quiet">
            {madeBy(l)} · open {untilText(l.expiresAt)}
          </Text>
          {keptRunning(l.machineId) !== undefined ? (
            <Text as="div" size="sm" tone="quiet" data-kept="">
              {keptRunning(l.machineId)}
            </Text>
          ) : null}
        </SettingsListRow>
      ))}
    </SettingsList>
  );
}

function SharePort({ disabled, act }: { disabled: boolean; act: Act }) {
  const call = useHubCall();
  const machines = useData(selectMachines) ?? [];
  const [machine, setMachine] = useState<string | undefined>(undefined);
  const [port, setPort] = useState("");
  const chosen = machine ?? machines[0]?.machine.machineId;
  const n = Number(port);
  const ok = chosen !== undefined && Number.isInteger(n) && n >= 1 && n <= 65535;
  return (
    <SettingsRow
      title="Share a port"
      hint="Pick a dev server already running on one of the workspace's machines: its port becomes a link that works for two hours."
      control={
        <span style={{ display: "flex", gap: "var(--space-2)" }}>
          <Select aria-label="Machine" value={chosen} onValueChange={setMachine} options={machines.map((m) => ({ value: m.machine.machineId, label: m.machine.name }))} />
          <Input aria-label="Port" inputMode="numeric" placeholder="5173" value={port} style={{ width: "10ch" }} disabled={disabled} onChange={(e) => setPort(e.target.value.replace(/\D/g, "").slice(0, 5))} />
          <Button
            variant="secondary"
            disabled={disabled || !ok}
            onClick={() => {
              if (chosen !== undefined) void act("The port wasn’t shared", () => call("share_port", { machineId: chosen, port: n }).then(() => setPort("")));
            }}
          >
            Share
          </Button>
        </span>
      }
    />
  );
}
